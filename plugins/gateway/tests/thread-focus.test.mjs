// Thread focus: the thread being answered stays the subject, its starter is never lost, other channel
// messages reach the model after the thread as labeled background, and messages show when they were posted.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeEmberConfig } from "../src/platforms/ember/config.js";
import { EmberClient } from "../src/platforms/ember/client.js";
import { getChannelHistory, getThreadHistory, formatHistory, formatMessageTime } from "../src/history/messages.js";
import { sqliteTimestamp, storeMessage } from "../src/history/store.js";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";
import { buildMessagesForModel, compactDynamicSystemParts, flattenConversationForVerifier } from "../src/runtime/turn-handler.js";
import { fetchThreadHistory } from "../src/platforms/slack/helpers.js";
import { SlackWorkspaceClient } from "../src/platforms/slack/workspace-client.js";
import { DiscordClient } from "../src/platforms/discord/client.js";

const SECRET = "test-secret-0123456789abcdef";
const ORIGIN = "https://chat.example.com";
// One DB per test file: the history reader caches its connection per process.
const DIR = mkdtempSync(join(tmpdir(), "thread-focus-"));
const DB = join(DIR, "messages.db");
test.after(() => rmSync(DIR, { recursive: true, force: true }));

const NY = "America/New_York";
const CONFIG = { identity: { assistant_name: "Botley" }, deployment: { name: "test" }, history: { enabled: true, db_path: DB }, time: { default_timezone: NY } };

// Synthetic fixtures: Alice asks in the channel, Bob posts an unrelated question earlier, Carol asks the bot in Alice's thread.
const AT = {
  bob: "2026-01-05T12:00:00.000Z", // 07:00 EST
  alice: "2026-01-05T14:30:00.000Z", // 09:30 EST
  botReply: "2026-01-05T14:31:00.000Z",
  carol: "2026-01-05T14:35:00.000Z", // 09:35 EST
};
const BOB_TEXT = "Does anyone know how to resend a billing invoice?";
const ALICE_TEXT = "How do I export the widget report as CSV?";
const ALICE_EDITED = "How do I export the widget report as CSV? (edited: from the dashboard)";
const CAROL_TEXT = "Botley can you help with the question above?";

/** The serialized request a provider is sent: every system and message text, in order. */
const serialize = (messages) => messages.map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => p.text || "").join("\n"))).join("\n\n");

function emberMessage({ id, user, name, text, at, role = "member" }) {
  return { id, created_at: at, creator: { id: user, name, role }, body: { plain_text: text, html: `<div>${text}</div>` } };
}

function payload({ user = "carol", name = "Carol", roomId = "room1", roomName = "general", messageId, plain, thread = null, key = "bot7-good" }) {
  return {
    user: { id: user, name },
    room: { id: roomId, name: roomName, path: `/rooms/${roomId}/${key}/messages${thread ? `?thread=${thread}` : ""}` },
    message: {
      id: messageId,
      body: { html: `<div>${plain}</div>`, plain },
      path: thread ? `/rooms/${roomId}/threads/${thread}/@${messageId}` : `/rooms/${roomId}/@${messageId}`,
    },
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A fake Ember: routes[`${roomId}` or `${roomId}?thread=${id}`] answer GETs (a number is a status); keys outside `validKeys` get 401. */
function fakeEmber({ routes, validKeys = ["bot7-good"], roomKeys = {} }) {
  const calls = [];
  let next = 100;
  const impl = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ method: init.method || "GET", url: u.pathname + u.search });
    if (init.method === "POST") return new Response(null, { status: 201, headers: { Location: `${ORIGIN}/rooms/x/@b${next++}` } });
    if (init.method === "PUT" || init.method === "DELETE") return new Response(null, { status: 204 });
    const [, roomId, key] = /^\/rooms\/([^/]+)\/([^/]+)\/messages/.exec(u.pathname) || [];
    if (!validKeys.includes(key) && roomKeys[roomId] !== decodeURIComponent(key)) return json({ error: "Unknown bot key" }, 401);
    const thread = u.searchParams.get("thread");
    const route = routes[thread ? `${roomId}?thread=${thread}` : roomId];
    if (typeof route === "number") return new Response("", { status: route });
    return json(route ?? []);
  };
  return { calls, impl };
}

async function startEmber(t, { fetcher, settings = {} }) {
  const turns = [];
  const client = new EmberClient({
    deployment: { identity: { assistant_name: "Botley" }, history: { enabled: true, db_path: DB }, profiles: { defaults: { chat: { label: "chat" } } } },
    settings: {
      ...normalizeEmberConfig({ enabled: true, origin: ORIGIN, webhook_secret: SECRET, workspace: "acme", ack_boost: false, watch_threads: false, bot_key: "bot7-good", ...settings }),
      port: 0,
      progressEditMs: 1,
      fileSettleInitialMs: 0, fileSettleMaxMs: 0,
    },
    logger: { log() {}, warn() {}, error() {} },
    fetchImpl: fetcher.impl,
    turnHandler: async (args) => {
      turns.push(args);
      return { text: "ok", toolsUsed: [] };
    },
  });
  await client.start();
  t.after(() => client.stop());
  const port = client.server.address().port;
  const hook = (body) => fetch(`http://127.0.0.1:${port}/ember/${SECRET}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { client, hook, turns };
}

const BOB = emberMessage({ id: "bob1", user: "bob", name: "Bob", text: BOB_TEXT, at: AT.bob });
const ALICE = emberMessage({ id: "alice1", user: "alice", name: "Alice", text: ALICE_TEXT, at: AT.alice });
const ALICE_EDIT = { ...ALICE, body: { plain_text: ALICE_EDITED, html: "" } };
const BOT_REPLY = emberMessage({ id: "botr1", user: "bot7", name: "Botley", text: "Let me look.", at: AT.botReply, role: "bot" });
const CAROL = emberMessage({ id: "carol1", user: "carol", name: "Carol", text: CAROL_TEXT, at: AT.carol });

test("Ember: room read then a thread mention keeps the starter, its edit and real times; the request puts the thread before background", async (t) => {
  const fetcher = fakeEmber({ routes: { room1: [BOB, ALICE], "room1?thread=alice1": [ALICE_EDIT, BOT_REPLY, CAROL] } });
  const { client, hook, turns } = await startEmber(t, { fetcher, settings: { rooms: [{ id: "room1", name: "general" }] } });

  // The room reader stores both top-level messages first, on the room timeline (thread_id = room).
  assert.equal(await client.roomsReader.ingest({ id: "room1", name: "general" }), 2);
  await hook(payload({ messageId: "carol1", plain: CAROL_TEXT, thread: "alice1" }));
  await client.whenIdle();

  // The turn gets the live thread: Alice's edited question first and flagged, then the bot's reply; not Carol's own message.
  const [turn] = turns;
  assert.equal(turn.context.isThread, true);
  assert.deepEqual(turn.history.map((h) => [h.role, h.user_name, h.content, h.timestamp, h.thread_starter]), [
    ["user", "Alice", ALICE_EDITED, "2026-01-05 14:30:00", true],
    ["assistant", "Assistant", "Let me look.", "2026-01-05 14:31:00", false],
  ]);
  assert.ok(!turn.context.threadSyncFailed);

  // Stored: the room-read row was refreshed and moved into the thread, not dropped by INSERT OR IGNORE.
  const thread = getThreadHistory({ dbPath: DB, platform: "ember", workspace: "acme", threadId: "room1:alice1" });
  assert.deepEqual([thread[0].user_name, thread[0].content, thread[0].timestamp, thread[0].thread_starter], ["Alice", ALICE_EDITED, "2026-01-05 14:30:00", 1]);
  // Channel history still lists it outside the thread, and leaves the thread out when answering inside it.
  const channel = getChannelHistory({ dbPath: DB, platform: "ember", workspace: "acme", channelId: "room1" });
  assert.deepEqual(channel.slice(0, 2).map((row) => [row.user_name, row.timestamp]), [["Bob", "2026-01-05 12:00:00"], ["Alice", "2026-01-05 14:30:00"]]);
  const background = getChannelHistory({ dbPath: DB, platform: "ember", workspace: "acme", channelId: "room1", excludeThreadId: "room1:alice1" });
  assert.deepEqual(background.map((row) => row.user_name), ["Bob"]);

  // The serialized request: Current Thread framing, the thread (starter labeled, with times), then background, then the message.
  const parts = buildSystemPromptParts({ config: CONFIG, context: turn.context, profile: null, memories: [], history: turn.history, skipThreadHistory: true, text: turn.text });
  const messages = buildMessagesForModel({ systemParts: parts, history: turn.history, text: turn.text, context: turn.context, modelDefinition: {} });
  const request = serialize(messages);
  const at = (needle) => {
    const index = request.indexOf(needle);
    assert.ok(index >= 0, `request contains ${needle}`);
    return index;
  };
  const order = [
    at("## Current Thread\nFocus on this thread."),
    at(`[Thread starter · 2026-01-05 09:30 EST] [Alice] ${ALICE_EDITED}`),
    at("[2026-01-05 09:31 EST] Let me look."),
    at("## Background Channel Context (Other Messages — May Be Unrelated)"),
    at(`[2026-01-05 07:00 EST] [Bob] ${BOB_TEXT}`),
    at(`## Current Message\n${CAROL_TEXT}`),
  ];
  assert.deepEqual([...order].sort((a, b) => a - b), order, "thread, then background, then the current message");
  assert.equal(request.split(BOB_TEXT).length, 2, "background appears once");
  assert.match(request, /do not answer them or assume they are the question/);
  assert.ok(!parts.dynamic.includes(BOB_TEXT), "background is not in the system prompt ahead of the thread");
  // The verifier still gets the channel context, and the conversation with the same names, times and starter label.
  assert.match(parts.channelHistory, /\[2026-01-05 07:00 EST\] \[Bob\]/);
  const conversation = flattenConversationForVerifier({ history: turn.history, timeZone: parts.historyFormat.timeZone, markThreadStarter: parts.historyFormat.markThreadStarter });
  assert.equal(conversation, `USER: [Thread starter · 2026-01-05 09:30 EST] [Alice] ${ALICE_EDITED}\nASSISTANT: [2026-01-05 09:31 EST] Let me look.`);
  // Over budget, the compacted prompt drops channel context everywhere, as the verifier does.
  const compacted = buildMessagesForModel({ systemParts: compactDynamicSystemParts(parts), history: turn.history, text: turn.text, context: turn.context, modelDefinition: {} });
  assert.ok(!serialize(compacted).includes(BOB_TEXT));
});

test("Ember: a thread read without its parent warns the model; a new thread does not", async (t) => {
  const cases = {
    "HTTP 500": 500,
    "404": 404,
    "empty list": [],
    "malformed 200": { not: "a list" },
    "parent missing": [emberMessage({ id: "x1", user: "dave", name: "Dave", text: "side note", at: AT.carol })],
  };
  const routes = { "room2?thread=top2": 404 };
  for (const [index, answer] of Object.values(cases).entries()) routes[`room2?thread=p${index}`] = answer;
  const { client, hook, turns } = await startEmber(t, { fetcher: fakeEmber({ routes }) });

  for (const [index, name] of Object.keys(cases).entries()) {
    await hook(payload({ roomId: "room2", messageId: `reply${index}`, plain: CAROL_TEXT, thread: `p${index}` }));
    await client.whenIdle();
    assert.equal(turns[index].context.threadSyncFailed, true, name);
  }
  const { dynamic } = buildSystemPromptParts({ config: CONFIG, context: turns[0].context, profile: null, memories: [], history: turns[0].history });
  assert.match(dynamic, /## Current Thread\n.*\nNote: Earlier messages in this thread could not be loaded from the chat server\. Do NOT answer an unrelated message from Background Channel Context/);

  // A top-level mention opens its own thread: nothing earlier to miss, and it is not an existing thread.
  await hook(payload({ roomId: "room2", messageId: "top2", plain: "Botley, quick question" }));
  await client.whenIdle();
  const top = turns.at(-1);
  assert.ok(!top.context.threadSyncFailed);
  assert.equal(top.context.isThread, false);
});

test("Ember: history_limit keeps the thread starter and never the whole thread when the limit is 1", async (t) => {
  const replies = [1, 2, 3].map((n) => emberMessage({ id: `r${n}`, user: "bob", name: "Bob", text: `reply ${n}`, at: `2026-01-05T14:3${n}:00.000Z` }));
  const routes = { "room3?thread=a3": [{ ...ALICE, id: "a3" }, ...replies] };
  for (const [limit, expected] of [[1, [ALICE_TEXT]], [2, [ALICE_TEXT, "reply 3"]]]) {
    const { client, hook, turns } = await startEmber(t, { fetcher: fakeEmber({ routes }), settings: { history_limit: limit } });
    await hook(payload({ roomId: "room3", messageId: `q${limit}`, plain: "Botley?", thread: "a3" }));
    await client.whenIdle();
    assert.deepEqual(turns[0].history.map((h) => h.content), expected, `limit ${limit}`);
  }
});

test("Ember: a refused bot key reads the room with its webhook key, and only this bot's keys are kept", async (t) => {
  const starter = emberMessage({ id: "p9", user: "alice", name: "Alice", text: ALICE_TEXT, at: AT.alice });
  // The configured key is refused (401); the webhook's own key still opens room r9.
  const fetcher = fakeEmber({ routes: { "r9?thread=p9": [starter], r9: [starter] }, validKeys: [], roomKeys: { r9: "bot7-hook" } });
  const { client, hook, turns } = await startEmber(t, { fetcher, settings: { bot_key: "bot7-legacy", rooms: [{ id: "r9", name: "dev" }] } });

  await hook(payload({ roomId: "r9", roomName: "dev", messageId: "q9", plain: "Botley?", thread: "p9", key: "bot7-hook" }));
  await client.whenIdle();

  assert.equal(client.botKey, "bot7-legacy", "the room-scoped webhook key never replaces the bot key");
  assert.equal(client.roomKeys.get("r9"), "bot7-hook");
  const reads = fetcher.calls.filter((c) => c.method === "GET" && c.url.includes("?thread=p9")).map((c) => c.url);
  assert.deepEqual(reads, ["/rooms/r9/bot7-legacy/messages?thread=p9", "/rooms/r9/bot7-hook/messages?thread=p9"]);
  assert.equal(turns[0].history[0].content, ALICE_TEXT);
  assert.ok(!turns[0].context.threadSyncFailed);
  // The room reader falls back the same way.
  assert.equal((await client.roomsReader.page("r9")).messages[0].id, "p9");
  // A delivery carrying another bot's key is not kept for this bot.
  await hook(payload({ roomId: "r10", messageId: "q10", plain: "hi", key: "bot8-other" }));
  await client.whenIdle();
  assert.equal(client.roomKeys.has("r10"), false);
});

const slackTs = (iso) => (Date.parse(iso) / 1000).toFixed(6);

test("Slack: thread reads that fail, or lose the starter, are flagged; a recovered starter is not", async () => {
  const parent = { ts: slackTs(AT.alice), user: "U_ALICE", text: ALICE_TEXT };
  const reply = { ts: slackTs(AT.botReply), user: "U_BOB", text: "same question" };
  const trigger = { ts: slackTs(AT.carol), user: "U_CAROL", text: CAROL_TEXT };
  const event = { channel: "C1", thread_ts: parent.ts, ts: trigger.ts };
  const users = { info: async ({ user }) => ({ user: { real_name: user } }) };
  const read = (replies) => fetchThreadHistory({ conversations: { replies }, users }, event, "U_BOT");

  assert.equal((await read(async () => { throw new Error("ratelimited"); })).threadSyncFailed, true, "main read throws");
  assert.equal((await read(async () => ({ messages: [] }))).threadSyncFailed, true, "empty answer");
  assert.equal((await read(async ({ limit }) => {
    if (limit === 1) throw new Error("ratelimited");
    return { messages: [reply, trigger] };
  })).threadSyncFailed, true, "root recovery throws");
  assert.equal((await read(async ({ limit }) => ({ messages: limit === 1 ? [reply] : [reply, trigger] }))).threadSyncFailed, true, "root recovery finds no root");

  const recovered = await read(async ({ limit }) => ({ messages: limit === 1 ? [parent] : [reply, trigger] }));
  assert.equal(recovered.threadSyncFailed, undefined);
  assert.deepEqual(recovered.map((h) => [h.timestamp, h.thread_starter]), [["2026-01-05 14:30:00", true], ["2026-01-05 14:31:00", false]]);
});

function slackClientFake(replies) {
  return {
    apiCall: async () => ({ ok: true }),
    auth: { test: async () => ({ ok: true, user_id: "U_BOT" }) },
    users: { info: async ({ user }) => ({ ok: true, user: { id: user, name: user, real_name: { U_ALICE: "Alice", U_CAROL: "Carol" }[user] || user, profile: {} } }) },
    conversations: {
      info: async ({ channel }) => ({ ok: true, channel: { id: channel, name: "general" } }),
      replies,
      history: async () => ({ ok: true, messages: [] }),
    },
    chat: { postMessage: async () => ({ ok: true, ts: "9.1" }), update: async () => ({ ok: true }), delete: async () => ({ ok: true }) },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
  };
}

async function slackTurn(replies) {
  const turns = [];
  const ws = new SlackWorkspaceClient({
    deployment: { identity: { assistant_name: "Botley" }, deployment: { name: "test" }, history: { db_path: DB } },
    workspace: "acme",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: { log() {}, warn() {}, error() {} },
    turnHandler: async (args) => { turns.push(args); return { text: "ok" }; },
  });
  ws.workspaceId = "T_ACME";
  ws.botUserId = "U_BOT";
  const event = { type: "app_mention", channel: "C_SLACK", channel_type: "channel", user: "U_CAROL", ts: slackTs(AT.carol), thread_ts: slackTs(AT.alice), text: `<@U_BOT> ${CAROL_TEXT}` };
  await ws.processMessage({ event, client: slackClientFake(replies), say: async () => ({ ts: "9.9" }), forceReply: false });
  return turns[0];
}

test("Slack adapter to prompt: a thread reply is framed as the thread, starter first, background after", async () => {
  storeMessage({ dbPath: DB, platform: "slack", workspace: "acme", channelId: "C_SLACK", threadId: slackTs(AT.bob), userId: "U_BOB", userName: "Bob", role: "user", content: BOB_TEXT, platformMessageId: slackTs(AT.bob), timestamp: sqliteTimestamp(AT.bob) });
  const turn = await slackTurn(async () => ({ messages: [
    { ts: slackTs(AT.alice), user: "U_ALICE", text: ALICE_TEXT },
    { ts: slackTs(AT.carol), user: "U_CAROL", text: `<@U_BOT> ${CAROL_TEXT}` },
  ] }));
  assert.equal(turn.context.isThread, true);
  assert.ok(!turn.context.threadSyncFailed);
  const parts = buildSystemPromptParts({ config: CONFIG, context: turn.context, profile: null, memories: [], history: turn.history, skipThreadHistory: true });
  const request = serialize(buildMessagesForModel({ systemParts: parts, history: turn.history, text: turn.text, context: turn.context, modelDefinition: {} }));
  const starter = request.indexOf(`[Thread starter · 2026-01-05 09:30 EST] [Alice] ${ALICE_TEXT}`);
  const bob = request.indexOf(`[2026-01-05 07:00 EST] [Bob] ${BOB_TEXT}`);
  assert.ok(request.indexOf("## Current Thread") >= 0 && starter > request.indexOf("## Current Thread"));
  assert.ok(bob > starter, "background comes after the thread starter in the request");

  const failed = await slackTurn(async () => { throw new Error("ratelimited"); });
  assert.equal(failed.context.threadSyncFailed, true);
});

test("Discord adapter to prompt: a thread (channelId = threadId) gets thread framing and its parent channel as background", async (t) => {
  // The parent channel's own messages, and the thread's, are stored under their channel ids.
  storeMessage({ dbPath: DB, platform: "discord", workspace: "acme", channelId: "99", threadId: "99", userId: "D_BOB", userName: "Bob", role: "user", content: BOB_TEXT, platformMessageId: "50", timestamp: sqliteTimestamp(AT.bob) });
  const fetched = [
    { id: "100", author: { id: "D_ALICE", username: "Alice" }, content: ALICE_TEXT, createdTimestamp: Date.parse(AT.alice), attachments: new Map() },
    { id: "101", author: { id: "900", bot: true }, content: "Let me look.", createdTimestamp: Date.parse(AT.botReply), attachments: new Map() },
  ];
  const channel = {
    id: "100",
    name: "Widget export",
    parentId: "99",
    parent: { id: "99", name: "general" },
    isThread() { return true; },
    messages: { async fetch() { return new Map(fetched.map((m) => [m.id, m])); } },
    async sendTyping() {},
    async send() { return { id: "120", async edit() {}, async delete() {} }; },
  };
  const turns = [];
  const client = new DiscordClient({
    deployment: { identity: { assistant_name: "Botley" }, history: { db_path: DB }, profiles: { defaults: { chat: {} } } },
    adminId: "999",
    logger: { log() {}, warn() {}, error() {} },
    turnHandler: async (args) => { turns.push(args); return { text: "ok", toolsUsed: [] }; },
  });
  client.botUserId = "900";
  client.threadWatcher = { registerThread() {} };
  await client.processMessage({
    id: "102", guildId: "acme", channelId: "100", channel,
    author: { id: "D_CAROL", username: "Carol" }, content: `<@900> ${CAROL_TEXT}`,
    attachments: new Map(), mentions: { users: new Map([["900", { username: "Botley" }]]) },
  });
  const [turn] = turns;
  assert.equal(turn.context.channelId, turn.context.threadId);
  assert.equal(turn.context.isThread, true);
  assert.equal(turn.context.parentChannelId, "99");

  const parts = buildSystemPromptParts({ config: CONFIG, context: turn.context, profile: null, memories: [], history: turn.history, skipThreadHistory: true });
  const request = serialize(buildMessagesForModel({ systemParts: parts, history: turn.history, text: turn.text, context: turn.context, modelDefinition: {} }));
  const starter = request.indexOf(`[Thread starter · 2026-01-05 09:30 EST] [Alice] ${ALICE_TEXT}`);
  assert.ok(request.indexOf("## Current Thread") >= 0 && starter > request.indexOf("## Current Thread"));
  assert.ok(request.indexOf(`[2026-01-05 07:00 EST] [Bob] ${BOB_TEXT}`) > starter, "parent channel background after the thread");
  assert.equal(request.split(ALICE_TEXT).length, 2, "the thread is not repeated as channel history");
  assert.ok(!request.includes("## Recent Channel History"));
});

test("formatHistory: times in the deployment zone, an intro, and a starter label only on a known root", () => {
  const history = [
    { user_name: "Alice", content: "question", timestamp: "2026-01-05 14:30:00", thread_starter: 1 },
    { user_name: "Bob", content: "reply", timestamp: "2026-01-05T14:31:00.000Z", thread_starter: 0 },
    { role: "assistant", content: "answer" },
  ];
  assert.equal(
    formatHistory(history, "Current Thread", { timeZone: NY, markFirstAsThreadStarter: true, intro: "Focus here." }),
    "## Current Thread\nFocus here.\n[Thread starter · 2026-01-05 09:30 EST] [Alice] question\n[2026-01-05 09:31 EST] [Bob] reply\n[assistant] answer",
  );
  // A window cut from a long thread, or unflagged history: nothing is called the starter.
  assert.ok(!formatHistory(history.slice(1), "T", { timeZone: NY, markFirstAsThreadStarter: true }).includes("Thread starter"));
  assert.equal(formatHistory([{ user_name: "A", content: "x" }], "T", { markFirstAsThreadStarter: true }), "## T\n[A] x");
  assert.equal(formatMessageTime("not a time"), "");
});

test("sqliteTimestamp: real times convert, extremes and junk give null instead of throwing", () => {
  assert.equal(sqliteTimestamp("2026-01-05T14:30:00.043Z"), "2026-01-05 14:30:00");
  assert.equal(sqliteTimestamp(Date.parse(AT.alice)), "2026-01-05 14:30:00");
  for (const value of [1e20, -1e20, Infinity, NaN, "junk", null, undefined, ""]) assert.equal(sqliteTimestamp(value), null, String(value));
});

test("outside a thread, channel history keeps its plain title, with times", () => {
  const context = { platform: "ember", workspace: "acme", channelId: "room1", threadId: "room1", channelName: "general", userName: "Carol", permissionLevel: "chat" };
  const { dynamic, historyFormat, turnPreamble } = buildSystemPromptParts({ config: CONFIG, context, profile: null, memories: [], history: [] });
  assert.match(dynamic, /## Recent Channel History\nRecent messages in this channel, oldest first, for context\.\n\[2026-01-05 07:00 EST\] \[Bob\]/);
  assert.ok(!dynamic.includes("## Current Thread"));
  assert.ok(!dynamic.includes("Background Channel Context"));
  assert.equal(turnPreamble, "");
  assert.deepEqual(historyFormat, { timeZone: NY, markThreadStarter: false });
});

test("Discord threads honor the parent channel's history opt-outs, by id or name, direct and watched, under the thread's own", () => {
  // The contexts the Discord adapter builds: a direct turn is keyed by the thread, a watched one by the parent.
  const base = { platform: "discord", workspace: "acme", userName: "Carol", permissionLevel: "chat", isThread: true };
  const direct = { ...base, channelId: "100", channelName: "Widget export", threadId: "100", parentChannelId: "99", parentChannelName: "general" };
  const watched = { ...base, channelId: "99", channelName: "general", threadId: "100", threadName: "Widget export" };
  const background = (context, channels) => {
    const config = { ...CONFIG, acl: { workspaces: { acme: { channels } } } };
    const parts = buildSystemPromptParts({ config, context, profile: null, memories: [], history: [] });
    return parts.dynamic.includes(BOB_TEXT);
  };
  for (const [name, context] of Object.entries({ direct, watched })) {
    assert.equal(background(context, {}), true, `${name}: parent background by default`);
    for (const key of ["99", "general"]) {
      assert.equal(background(context, { [key]: { history: { channel_context: false } } }), false, `${name}: parent ${key} channel_context false`);
      assert.equal(background(context, { [key]: { history: { channel_limit: 0 } } }), false, `${name}: parent ${key} channel_limit 0`);
    }
    for (const key of ["100", "Widget export"]) {
      assert.equal(background(context, { [key]: { history: { channel_context: false } } }), false, `${name}: thread ${key} opt-out`);
      // The thread's explicit setting wins over the parent's.
      assert.equal(background(context, { general: { history: { channel_context: false } }, [key]: { history: { channel_context: true } } }), true, `${name}: thread ${key} opts back in`);
    }
  }
});
