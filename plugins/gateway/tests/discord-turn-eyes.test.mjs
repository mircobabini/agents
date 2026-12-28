import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { DiscordClient } from "../src/platforms/discord/client.js";
import { DiscordThreadWatcher } from "../src/platforms/discord/thread-watcher.js";
import { addEyesReaction } from "../src/platforms/discord/helpers.js";
import { getWatchedThread, registerWatchedThread } from "../src/history/store.js";

const BOT = "900";
const HUMAN = "901";
const PARENT = "99";
const THREAD = "100";

function makeReactionHarness({ failReact = false, failRemove = false, returnReaction = true } = {}) {
  const events = [];
  const reactionObj = {
    emoji: { name: "👀" },
    users: {
      async remove(userId) {
        events.push({ op: "remove", userId });
        if (failRemove) throw new Error("remove failed");
      },
    },
  };
  const cache = new Map();
  const message = {
    reactions: { cache },
    async react(emoji) {
      events.push({ op: "react", emoji });
      if (failReact) throw new Error("Missing Permissions");
      cache.set(emoji, reactionObj);
      return returnReaction ? reactionObj : undefined;
    },
  };
  return { message, events };
}

function setupDirect(t, {
  isThread = true,
  failReact = false,
  failRemove = false,
  failDelivery = false,
  turnHandler,
  content = `<@${BOT}> what dagger should I pair with this?`,
} = {}) {
  const dir = mkdtempSync(fileURLToPath(new URL("discord-eyes-", import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "history.db");
  const { message: reactionFields, events } = makeReactionHarness({ failReact, failRemove });

  let sendCount = 0;
  const threadChannel = {
    id: THREAD,
    name: "what dagger should I pair with this?",
    parentId: PARENT,
    parent: { id: PARENT, name: "wow" },
    isThread() { return true; },
    messages: { async fetch() { return new Map(); } },
    async sendTyping() { events.push({ op: "typing" }); },
    async send(payload) {
      sendCount += 1;
      events.push({ op: "send", count: sendCount, content: payload.content });
      if (sendCount === 1) {
        return {
          id: "109",
          async edit(p) {
            events.push({ op: "edit", content: p.content });
            if (failDelivery && !p.content.startsWith("⚠️")) throw new Error("edit failed");
          },
          async delete() { events.push({ op: "delete" }); },
        };
      }
      if (failDelivery) throw new Error("send failed");
      return { id: String(109 + sendCount) };
    },
  };

  const parentChannel = {
    id: PARENT,
    name: "wow",
    isThread() { return false; },
    messages: { async fetch() { return new Map(); } },
    async sendTyping() {},
    async send() { return { id: "108" }; },
  };

  const client = new DiscordClient({
    deployment: { history: { db_path: dbPath } },
    adminId: HUMAN,
    logger: { log() {}, warn() {}, error() {} },
    turnHandler: turnHandler || (async () => {
      events.push({ op: "turn" });
      return { text: "Hypnotic Blade.", toolsUsed: [] };
    }),
  });
  client.botUserId = BOT;
  client.threadWatcher = { registerThread() {} };

  const message = {
    id: "102",
    guildId: "acme",
    channelId: isThread ? THREAD : PARENT,
    channel: isThread ? threadChannel : parentChannel,
    author: { id: HUMAN, username: "Alex" },
    content,
    attachments: new Map(),
    mentions: { users: new Map([[BOT, { username: "Botley" }]]) },
    ...reactionFields,
    async startThread() {
      events.push({ op: "startThread" });
      return threadChannel;
    },
  };

  return { client, message, events, dbPath, threadChannel };
}

function setupWatcher(t, { turnHandler, failReact = false } = {}) {
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  const dir = mkdtempSync(fileURLToPath(new URL("discord-watcher-eyes-", import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "history.db");
  registerWatchedThread({ dbPath, threadTs: THREAD, channelId: PARENT, workspace: "acme", lastBotMessageTs: "101" });
  const thread = getWatchedThread({ dbPath, threadTs: THREAD, channelId: PARENT });

  const { message: reactionFields, events } = makeReactionHarness({ failReact });
  const latestMsg = {
    id: "105",
    author: { id: HUMAN, username: "Alex" },
    content: "what about level 35?",
    attachments: new Map(),
    ...reactionFields,
  };
  const ordered = [
    { id: "101", author: { id: BOT, bot: true }, content: "Hypnotic Blade.", attachments: new Map() },
    latestMsg,
  ];
  const channel = {
    id: THREAD,
    name: "dagger thread",
    parent: { id: PARENT, name: "wow" },
    guild: { name: "Acme Guild" },
    isThread() { return true; },
    messages: {
      async fetch({ before, after } = {}) {
        return new Map(
          ordered
            .filter((m) => (!before || BigInt(m.id) < BigInt(before)) && (!after || BigInt(m.id) > BigInt(after)))
            .map((m) => [m.id, m]),
        );
      },
    },
    async send(payload) {
      events.push({ op: "send", content: payload.content });
      return {
        id: "110",
        async edit(p) { events.push({ op: "edit", content: p.content }); },
        async delete() { events.push({ op: "delete" }); },
      };
    },
  };

  const watcher = new DiscordThreadWatcher({
    deployment: { history: { db_path: dbPath } },
    discordClient: { channels: { async fetch() { return channel; } } },
    botUserId: BOT,
    logger: { log() {}, warn() {}, error() {} },
    responseDecider: async () => ({ respond: true }),
    turnHandler: turnHandler || (async () => {
      events.push({ op: "turn" });
      return { text: "Still Hypnotic Blade.", toolsUsed: [] };
    }),
  });

  return { watcher, thread, events };
}

test("addEyesReaction adds eyes, removes bot reaction once, and falls back to cache", async () => {
  const { message, events } = makeReactionHarness({ returnReaction: false });
  const clear = await addEyesReaction(message, BOT);
  await clear();
  await clear();
  assert.deepEqual(events, [
    { op: "react", emoji: "👀" },
    { op: "remove", userId: BOT },
  ]);
});

test("addEyesReaction omits userId when botUserId is unset and swallows errors", async () => {
  const { message, events } = makeReactionHarness({ failRemove: true });
  const clear = await addEyesReaction(message);
  await clear();
  assert.deepEqual(events, [
    { op: "react", emoji: "👀" },
    { op: "remove", userId: undefined },
  ]);

  const failing = makeReactionHarness({ failReact: true });
  const noop = await addEyesReaction(failing.message, BOT);
  await noop();
  assert.deepEqual(failing.events, [{ op: "react", emoji: "👀" }]);
});

test("direct top-level mention adds eyes before turn and removes after reply delivery", async (t) => {
  const { client, message, events } = setupDirect(t, { isThread: false });
  await client.processMessage(message);

  const reactIdx = events.findIndex((e) => e.op === "react" && e.emoji === "👀");
  const turnIdx = events.findIndex((e) => e.op === "turn");
  const replyIdx = events.findIndex((e) => e.op === "send" && e.count === 2);
  const removeIdx = events.findIndex((e) => e.op === "remove" && e.userId === BOT);

  assert.ok(reactIdx >= 0, "expected eyes reaction");
  assert.ok(reactIdx < turnIdx, "eyes should appear before turn runs");
  assert.ok(replyIdx < removeIdx, "eyes should be removed after reply posts");
});

test("direct turn removes eyes when turnHandler throws", async (t) => {
  const { client, message, events } = setupDirect(t, {
    turnHandler: async () => { throw new Error("boom"); },
  });
  await client.processMessage(message);
  assert.equal(events.filter((e) => e.op === "react" && e.emoji === "👀").length, 1);
  assert.equal(events.filter((e) => e.op === "remove" && e.userId === BOT).length, 1);
});

test("direct turn removes eyes on silent result", async (t) => {
  const { client, message, events } = setupDirect(t, {
    turnHandler: async () => ({ silent: true, text: "", toolsUsed: [] }),
  });
  await client.processMessage(message);
  assert.equal(events.filter((e) => e.op === "react" && e.emoji === "👀").length, 1);
  assert.equal(events.filter((e) => e.op === "remove" && e.userId === BOT).length, 1);
});

test("direct turn removes eyes when delivery fails", async (t) => {
  const { client, message, events } = setupDirect(t, { failDelivery: true });
  await client.processMessage(message);
  assert.equal(events.filter((e) => e.op === "react" && e.emoji === "👀").length, 1);
  assert.equal(events.filter((e) => e.op === "remove" && e.userId === BOT).length, 1);
});

test("direct turn still completes when adding or removing eyes fails", async (t) => {
  const { client, message, events } = setupDirect(t, { failReact: true });
  await client.processMessage(message);
  assert.equal(events.filter((e) => e.op === "turn").length, 1);
  assert.equal(events.filter((e) => e.op === "remove").length, 0);
});

test("empty bot mention does not add eyes", async (t) => {
  const { client, message, events } = setupDirect(t, { content: `<@${BOT}>` });
  await client.processMessage(message);
  assert.equal(events.filter((e) => e.op === "react").length, 0);
  assert.equal(events.filter((e) => e.op === "turn").length, 0);
});

test("slow eyes reaction does not block turnHandler and still clears after react settles", async (t) => {
  let resolveReact;
  const reactPending = new Promise((resolve) => { resolveReact = resolve; });
  const { client, message, events } = setupDirect(t, {
    turnHandler: async () => {
      events.push({ op: "turn-start" });
      resolveReact();
      return { text: "Done", toolsUsed: [] };
    },
  });
  const origReact = message.react;
  message.react = async (emoji) => {
    events.push({ op: "react-start", emoji });
    await reactPending;
    return origReact(emoji);
  };
  await client.processMessage(message);

  const reactStartIdx = events.findIndex((e) => e.op === "react-start");
  const turnStartIdx = events.findIndex((e) => e.op === "turn-start");
  const removeIdx = events.findIndex((e) => e.op === "remove" && e.userId === BOT);
  assert.ok(reactStartIdx >= 0 && reactStartIdx < turnStartIdx, "react should start before turn");
  assert.ok(turnStartIdx < removeIdx, "slow react should not block turn and should still be cleared");
});

test("watched thread turn adds eyes on latest message and removes after delivery", async (t) => {
  const { watcher, thread, events } = setupWatcher(t);
  await watcher.checkThread(thread);

  const reactIdx = events.findIndex((e) => e.op === "react" && e.emoji === "👀");
  const turnIdx = events.findIndex((e) => e.op === "turn");
  const removeIdx = events.findIndex((e) => e.op === "remove" && e.userId === BOT);

  assert.ok(reactIdx >= 0 && reactIdx < turnIdx && turnIdx < removeIdx);
});

test("watched thread turn removes eyes on gate skip, silent exit, and error", async (t) => {
  for (const turnHandler of [
    async () => ({ gate: { action: "skip", new_message_count: 1 }, text: "", toolsUsed: [] }),
    async () => ({ silent: true, text: "", toolsUsed: [] }),
    async () => { throw new Error("boom"); },
  ]) {
    const { watcher, thread, events } = setupWatcher(t, { turnHandler });
    await watcher.checkThread(thread);
    assert.equal(events.filter((e) => e.op === "react" && e.emoji === "👀").length, 1);
    assert.equal(events.filter((e) => e.op === "remove" && e.userId === BOT).length, 1);
  }
});
