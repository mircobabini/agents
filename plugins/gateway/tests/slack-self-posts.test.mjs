import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SlackWorkspaceClient, buildBoltAppOptions } from "../src/platforms/slack/workspace-client.js";
import { createOwnPostTracker } from "../src/platforms/slack/own-posts.js";
import { storeMessage } from "../src/history/store.js";
import { storeSlackHistoryMessages } from "../src/platforms/slack/helpers.js";

const BOT_ID = "UBOT1";

function tempDbPath() {
  return join(mkdtempSync(join(tmpdir(), "gateway-self-posts-")), "messages.db");
}

function makeClient(dbPath) {
  const ws = new SlackWorkspaceClient({
    deployment: {
      identity: { assistant_name: "Botley" },
      history: { db_path: dbPath },
      people: {},
    },
    workspace: "acme",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    sharedSettings: {},
    logger: { log() {}, warn() {}, error() {} },
  });
  ws.botUserId = BOT_ID;
  ws.botId = "BBOT1";
  ws.selfPostSettleMs = 0;
  return ws;
}

function neverCalled(name) {
  return async () => { throw new Error(`${name} must not see the bot's own posts`); };
}

// Everything that runs ahead of the turn, all armed to fail if reached.
function armCollaborators(ws) {
  ws.userIdentities = { route: neverCalled("userIdentities.route") };
  ws.sessionBridge = { routeInbound: neverCalled("sessionBridge.routeInbound") };
  ws.observers = [{ name: "probe", onMessage: neverCalled("observer.onMessage") }];
}

async function deliver(ws, event, say = async () => { throw new Error("must not reply to itself"); }) {
  await ws.onMessage({ event, client: slackApi, say });
}

// No users.info: reaching the human path would throw, which is the point.
const slackApi = {
  conversations: { info: async () => ({ channel: { name: "team" } }) },
};

function rows(dbPath) {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare("SELECT session_id, channel_name, thread_id, user_id, user_name, role, content, metadata, platform_message_id, channel_type FROM messages ORDER BY id").all();
  } finally {
    db.close();
  }
}

test("a DM posted as the bot from outside the gateway is stored as a self-event assistant row", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  armCollaborators(ws);
  await deliver(ws, { channel: "D1", channel_type: "im", user: BOT_ID, text: "Weekly update draft", ts: "100.1" });
  const stored = rows(dbPath);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].role, "assistant");
  assert.equal(stored[0].user_id, BOT_ID);
  assert.equal(stored[0].user_name, "Botley");
  assert.equal(stored[0].channel_name, "dm");
  assert.equal(stored[0].thread_id, null);
  assert.equal(stored[0].channel_type, "im");
  assert.equal(stored[0].platform_message_id, "100.1");
  assert.equal(stored[0].session_id, null);
  assert.deepEqual(JSON.parse(stored[0].metadata), { source: "self-event" });
});

test("channel self-posts use the thread convention and redelivery does not duplicate", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  const event = { channel: "C1", channel_type: "channel", user: BOT_ID, text: "Deploy finished", ts: "200.1" };
  armCollaborators(ws);
  await deliver(ws, event);
  await deliver(ws, event);
  await deliver(ws, { ...event, ts: "200.2", thread_ts: "200.1", text: "Follow-up" });
  const stored = rows(dbPath);
  assert.equal(stored.length, 2);
  assert.equal(stored[0].thread_id, "200.1");
  assert.equal(stored[0].channel_name, "team");
  assert.equal(stored[1].thread_id, "200.1");
  assert.equal(stored[1].content, "Follow-up");
});

test("the session's own store adopts a self-event row that arrived first", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  await deliver(ws, { channel: "D1", channel_type: "im", user: BOT_ID, text: "…", ts: "300.1", thread_ts: "299.9" });
  storeMessage({
    dbPath,
    sessionId: "sess-1",
    platform: "slack",
    workspace: "acme",
    channelId: "D1",
    channelName: "dm",
    userId: BOT_ID,
    userName: "Botley",
    role: "assistant",
    threadId: "300.0",
    content: "Here is the full reply.",
    metadata: { model: "test" },
    platformMessageId: "300.1",
    channelType: "im",
  });
  const stored = rows(dbPath);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].session_id, "sess-1");
  assert.equal(stored[0].thread_id, "300.0");
  assert.equal(stored[0].content, "Here is the full reply.");
  assert.deepEqual(JSON.parse(stored[0].metadata), { model: "test" });
});

test("a thread re-fetch under a cron post keeps the parent as a self-event row", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  await deliver(ws, { channel: "C1", channel_type: "channel", user: BOT_ID, text: "Daily report", ts: "400.1" });
  storeSlackHistoryMessages({
    deployment: { history: { db_path: dbPath } },
    workspace: "acme",
    event: { channel: "C1" },
    history: [{ ts: "400.1", user_id: BOT_ID, user_name: "Botley", role: "assistant", content: "Daily report" }],
    threadId: "400.1",
    channelType: "channel",
    sessionId: "sess-reply",
  });
  const stored = rows(dbPath);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].session_id, null);
  assert.equal(JSON.parse(stored[0].metadata).source, "self-event");
});

test("a session store in another workspace does not adopt the self-event row", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  await deliver(ws, { channel: "D1", channel_type: "im", user: BOT_ID, text: "mine", ts: "310.1" });
  storeMessage({
    dbPath,
    sessionId: "sess-other",
    platform: "slack",
    workspace: "other-ws",
    channelId: "D9",
    channelName: "dm",
    userId: BOT_ID,
    userName: "Botley",
    role: "assistant",
    content: "theirs",
    metadata: { model: "test" },
    platformMessageId: "310.1",
    channelType: "im",
  });
  const stored = rows(dbPath);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].session_id, null);
  assert.equal(stored[0].content, "mine");
});

test("a self-event arriving after the session stored the reply is ignored", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  storeMessage({
    dbPath,
    sessionId: "sess-2",
    platform: "slack",
    workspace: "acme",
    channelId: "D1",
    channelName: "dm",
    userId: BOT_ID,
    userName: "Botley",
    role: "assistant",
    content: "Full reply",
    metadata: { interim: true },
    platformMessageId: "400.1",
    channelType: "im",
  });
  await deliver(ws, { channel: "D1", channel_type: "im", user: BOT_ID, text: "Full reply", ts: "400.1" });
  const stored = rows(dbPath);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].session_id, "sess-2");
  assert.deepEqual(JSON.parse(stored[0].metadata), { interim: true });
});

test("a session store never adopts a row that is not a self-event", () => {
  const dbPath = tempDbPath();
  const base = {
    dbPath,
    platform: "slack",
    workspace: "acme",
    channelId: "D1",
    channelName: "dm",
    userId: BOT_ID,
    userName: "Botley",
    role: "assistant",
    platformMessageId: "500.1",
    channelType: "im",
  };
  storeMessage({ ...base, sessionId: "sess-a", content: "First", metadata: { interim: true } });
  storeMessage({ ...base, sessionId: "sess-b", content: "Second", metadata: { model: "x" } });
  const stored = rows(dbPath);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].session_id, "sess-a");
  assert.equal(stored[0].content, "First");
});

test("the Bolt app is built with ignoreSelf off so own events reach the listener", () => {
  const options = buildBoltAppOptions({ botToken: "xoxb-1", appToken: "xapp-1", socketMode: true });
  assert.equal(options.ignoreSelf, false);
  assert.equal(options.token, "xoxb-1");
  assert.equal(options.appToken, "xapp-1");
  assert.equal(options.socketMode, true);
});

test("legacy bot_message events carrying our bot id are stored as self-posts", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  armCollaborators(ws);
  await deliver(ws, { channel: "C1", channel_type: "channel", subtype: "bot_message", bot_id: "BBOT1", text: "Posted with a username override", ts: "600.1" });
  // Another bot's post is not ours: it takes the normal path (and drops on subtype).
  ws.userIdentities = null;
  ws.sessionBridge = null;
  ws.observers = [];
  await deliver(ws, { channel: "C1", channel_type: "channel", subtype: "bot_message", bot_id: "BOTHER", text: "Another bot", ts: "600.2" }, async () => {});
  const stored = rows(dbPath);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].platform_message_id, "600.1");
});

test("echoes of posts this gateway made itself are skipped, redelivery included", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  armCollaborators(ws);
  ws.rememberPosted({ ts: "700.1" });
  await deliver(ws, { channel: "D1", channel_type: "im", user: BOT_ID, text: "placeholder…", ts: "700.1" });
  await deliver(ws, { channel: "D1", channel_type: "im", user: BOT_ID, text: "placeholder…", ts: "700.1" });
  assert.equal(rows(dbPath).length, 0);
  assert.equal(ws.ownPosts.size, 1);
  await deliver(ws, { channel: "D1", channel_type: "im", user: BOT_ID, text: "a different post", ts: "700.2" });
  assert.equal(rows(dbPath).length, 1);
});

test("the settle delay runs before the tracker is consulted", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  armCollaborators(ws);
  ws.selfPostSettleMs = 20;
  const delivery = deliver(ws, { channel: "D1", channel_type: "im", user: BOT_ID, text: "chunk 2", ts: "710.2" });
  ws.rememberPosted({ ts: "710.2" });
  await delivery;
  assert.equal(rows(dbPath).length, 0);
});

test("system subtypes authored by the bot are not stored as things it said", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  armCollaborators(ws);
  for (const subtype of ["channel_join", "channel_topic", "channel_purpose"]) {
    await deliver(ws, { channel: "C1", channel_type: "channel", user: BOT_ID, subtype, text: `<@${BOT_ID}> did ${subtype}`, ts: `720.${subtype.length}` });
  }
  await deliver(ws, { channel: "C1", channel_type: "channel", user: BOT_ID, subtype: "thread_broadcast", thread_ts: "720.0", text: "broadcast reply", ts: "721.1" });
  const stored = rows(dbPath);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].content, "broadcast reply");
});

test("the own-post tracker forgets entries after the ttl", () => {
  let clock = 1000;
  const tracker = createOwnPostTracker({ ttlMs: 100, now: () => clock });
  tracker.remember("1.1");
  tracker.remember(undefined);
  tracker.remember("");
  assert.equal(tracker.size, 1);
  clock = 1201;
  tracker.remember("1.2");
  assert.equal(tracker.size, 1);
  assert.equal(tracker.has("1.1"), false);
  assert.equal(tracker.has("1.2"), true);
  assert.equal(tracker.has("1.2"), true);
});

test("a captionless file post is stored with a file summary", async () => {
  const dbPath = tempDbPath();
  const ws = makeClient(dbPath);
  armCollaborators(ws);
  await deliver(ws, {
    channel: "C1",
    channel_type: "channel",
    user: BOT_ID,
    ts: "800.1",
    files: [{ name: "report.pdf", mimetype: "application/pdf" }, { title: "chart" }],
  });
  const stored = rows(dbPath);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].content, "[shared files: report.pdf application/pdf, chart]");
});
