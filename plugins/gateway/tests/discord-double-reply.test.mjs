import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DiscordClient } from "../src/platforms/discord/client.js";
import { DiscordThreadWatcher } from "../src/platforms/discord/thread-watcher.js";
import { fetchThreadHistory, isBotMentioned, storeDiscordHistoryMessages } from "../src/platforms/discord/helpers.js";
import { getWatchedThread } from "../src/history/store.js";

const BOT = "900";
const HUMAN = "901";
const THREAD = "100";
const CHANNEL = "99";
const CREATED = Date.parse("2026-11-17T06:29:44Z");
const logger = { log() {}, warn() {}, error() {} };

function message(id, authorId, content, { bot = false, mentions } = {}) {
  return {
    id, author: { id: authorId, username: "Example User", bot }, content,
    createdTimestamp: CREATED + Number(id), attachments: new Map(), ...(mentions ? { mentions } : {}),
  };
}

function setup(t, { turnText = "Example answer" } = {}) {
  const dir = mkdtempSync(fileURLToPath(new URL(".discord-double-", import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  const dbPath = join(dir, "history.db");
  const calls = { decider: [], turns: [], sent: [] };
  const messages = [message(THREAD, HUMAN, "Check the example report?"), message("101", BOT, "Which totals?", { bot: true }), message("102", HUMAN, "the totals look off")];
  let nextId = 200;
  const channel = {
    id: THREAD,
    name: "Example thread",
    parent: { id: CHANNEL, name: "general" },
    parentId: CHANNEL,
    isThread() { return true; },
    messages: {
      async fetch({ before, after } = {}) {
        return new Map(messages
          .filter((msg) => (!before || BigInt(msg.id) < BigInt(before)) && (!after || BigInt(msg.id) > BigInt(after)))
          .map((msg) => [msg.id, msg]));
      },
    },
    async sendTyping() {},
    async send(payload) {
      calls.sent.push(payload);
      const id = String(nextId++);
      return { id, async edit() {}, async delete() {} };
    },
  };
  const deployment = { history: { db_path: dbPath } };
  const watcher = new DiscordThreadWatcher({
    deployment,
    discordClient: { channels: { async fetch() { return channel; } } },
    botUserId: BOT,
    logger,
    responseDecider: async (args) => { calls.decider.push(args); return { respond: true }; },
    turnHandler: async (args) => { calls.turns.push(args); return { text: turnText, toolsUsed: [], showModelFooter: false }; },
  });
  watcher.registerThread({ threadId: THREAD, channelId: CHANNEL, workspace: "acme", botMessageId: "101" });
  const thread = () => getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL });
  const rows = () => {
    const db = new Database(dbPath, { readonly: true });
    try { return db.prepare("SELECT * FROM messages ORDER BY id").all(); } finally { db.close(); }
  };
  return { watcher, channel, messages, calls, dbPath, deployment, thread, rows };
}

test("isBotMentioned covers user mentions, reply-pings, role mentions, and literal text", () => {
  assert.equal(isBotMentioned({ content: "hi", mentions: { users: new Map([[BOT, {}]]) } }, BOT), true);
  assert.equal(isBotMentioned({ content: "hi", mentions: { users: new Map(), roles: [{ tags: { botId: BOT } }] } }, BOT), true);
  assert.equal(isBotMentioned({ content: `<@!${BOT}> hi` }, BOT), true);
  assert.equal(isBotMentioned({ content: "<@902> hi", mentions: { users: new Map([["902", {}]]), roles: [] } }, BOT), false);
  assert.equal(isBotMentioned({ content: `<@${BOT}>` }, ""), false);
});

test("watcher skips a reply-ping mention the inline handler answers", async (t) => {
  const { watcher, messages, calls, thread } = setup(t);
  messages[2] = message("102", HUMAN, "what about this one?", { mentions: { users: new Map([[BOT, {}]]), roles: [] } });
  await watcher.checkThread(thread());
  assert.equal(calls.decider.length, 0);
  assert.equal(calls.turns.length, 0);
  assert.equal(calls.sent.length, 0);
});

test("watcher skips a bot-role mention", async (t) => {
  const { watcher, messages, calls, thread } = setup(t);
  messages[2] = message("102", HUMAN, "<@&555> what about this?", { mentions: { users: new Map(), roles: [{ tags: { botId: BOT } }] } });
  await watcher.checkThread(thread());
  assert.equal(calls.decider.length, 0);
  assert.equal(calls.turns.length, 0);
});

test("watcher skips a thread while an inline turn is in flight, then resumes", async (t) => {
  const { watcher, calls, thread } = setup(t);
  const release = watcher.beginInlineTurn(THREAD);
  await watcher.checkThread(thread());
  assert.equal(calls.decider.length, 0);
  assert.equal(calls.turns.length, 0);
  assert.equal(thread().status, "active");
  release();
  release();
  assert.equal(watcher.hasInlineTurn(THREAD), false);
  await watcher.checkThread({ ...thread(), next_check_at: null });
  assert.equal(calls.turns.length, 1);
});

test("watcher re-checks for an inline turn that starts after its decision", async (t) => {
  const { watcher, calls, thread } = setup(t);
  watcher.responseDecider = async (args) => {
    calls.decider.push(args);
    watcher.beginInlineTurn(THREAD);
    return { respond: true };
  };
  await watcher.checkThread(thread());
  assert.equal(calls.decider.length, 1);
  assert.equal(calls.turns.length, 0);
  assert.equal(calls.sent.length, 0);
  assert.equal(thread().status, "active");
});

test("inline mention turn marks the watched thread in flight until it finishes", async (t) => {
  const { watcher, channel, messages, calls, deployment, thread } = setup(t);
  let watcherDuringTurn = null;
  const client = new DiscordClient({
    deployment,
    adminId: HUMAN,
    logger,
    turnHandler: async () => {
      await watcher.checkThread(thread());
      watcherDuringTurn = { decider: calls.decider.length, turns: calls.turns.length, inFlight: watcher.hasInlineTurn(THREAD) };
      return { text: "Inline answer", toolsUsed: [], showModelFooter: false };
    },
  });
  client.botUserId = BOT;
  client.threadWatcher = watcher;
  const mention = { ...message("103", HUMAN, "can you look?", { mentions: { users: new Map([[BOT, {}]]), roles: [] } }), guildId: "acme", channelId: THREAD, channel };
  messages.push(mention);
  await client.processMessage(mention);
  assert.deepEqual(watcherDuringTurn, { decider: 0, turns: 0, inFlight: true });
  assert.equal(watcher.hasInlineTurn(THREAD), false);
});

test("inline turn releases the in-flight mark when the turn throws", async (t) => {
  const { watcher, channel, deployment } = setup(t);
  const client = new DiscordClient({
    deployment, adminId: HUMAN, logger,
    turnHandler: async () => { throw new Error("model down"); },
  });
  client.botUserId = BOT;
  client.threadWatcher = watcher;
  const mention = { ...message("103", HUMAN, `<@${BOT}> hi`), guildId: "acme", channelId: THREAD, channel };
  await client.processMessage(mention);
  assert.equal(watcher.hasInlineTurn(THREAD), false);
});

test("watcher reply stores its message id so history backfill dedupes it", async (t) => {
  const { watcher, channel, messages, deployment, thread, rows } = setup(t);
  await watcher.checkThread(thread());
  const reply = rows().find((row) => row.role === "assistant" && JSON.parse(row.metadata).watchedThread);
  const replyId = reply.platform_message_id;
  assert.ok(replyId);
  const assistantBefore = rows().filter((row) => row.role === "assistant").length;
  messages.push(message(replyId, BOT, "Example answer", { bot: true }), message("300", HUMAN, `<@${BOT}> thanks`));
  const history = await fetchThreadHistory(channel, BOT, { beforeId: "300" });
  storeDiscordHistoryMessages({ deployment, workspace: "acme", channelId: THREAD, channelName: "Example thread", history, threadId: THREAD, channelType: "public" });
  const after = rows();
  assert.equal(after.filter((row) => row.role === "assistant").length, assistantBefore);
  assert.equal(after.filter((row) => row.platform_message_id === replyId).length, 1);
});

test("history backfill stores the thread title and the message's own time", async (t) => {
  const { channel, deployment, rows } = setup(t);
  const history = await fetchThreadHistory(channel, BOT, { beforeId: "102" });
  storeDiscordHistoryMessages({ deployment, workspace: "acme", channelId: THREAD, channelName: "Example thread", history, threadId: THREAD, channelType: "public" });
  const stored = rows();
  assert.equal(stored.length, 2);
  assert.ok(stored.every((row) => row.channel_name === "Example thread"));
  assert.equal(stored.find((row) => row.platform_message_id === "101").timestamp, new Date(CREATED + 101).toISOString().replace("T", " ").slice(0, 19));
});

test("inline backfill passes the thread title, not the thread id", async (t) => {
  const { watcher, channel, messages, deployment, rows } = setup(t);
  const client = new DiscordClient({
    deployment, adminId: HUMAN, logger,
    turnHandler: async () => ({ text: "Inline answer", toolsUsed: [], showModelFooter: false }),
  });
  client.botUserId = BOT;
  client.threadWatcher = watcher;
  const mention = { ...message("103", HUMAN, `<@${BOT}> hi`), guildId: "acme", channelId: THREAD, channel };
  messages.push(mention);
  await client.processMessage(mention);
  const backfilled = rows().filter((row) => JSON.parse(row.metadata || "{}").fetchedForContext);
  assert.ok(backfilled.length > 0);
  assert.ok(backfilled.every((row) => row.channel_name === "Example thread"));
});
