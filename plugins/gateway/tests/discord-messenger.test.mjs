import { test } from "node:test";
import assert from "node:assert/strict";
import { createDiscordMessenger, allowedMentionsFor, _toUnicode } from "../src/platforms/discord/messenger.js";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createReminder } from "../src/services/reminders/store.js";
import { processDueReminders } from "../src/services/reminders/scheduler.js";
import { registerMessenger, unregisterMessenger } from "../src/services/reminders/messengers.js";

test("Discord wildcard messenger pings the reminder owner on fire and nudge", async (t) => {
  const dir = mkdtempSync(fileURLToPath(new URL("discord-reminder-", import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "reminders.db");
  const d = fakeDiscord();
  registerMessenger("discord", "*", createDiscordMessenger(d));
  t.after(() => unregisterMessenger("discord", "*"));
  createReminder({ dbPath, platform: "discord", workspace: "acme", channelId: "C1", userId: "123", userName: "Example User", text: "take out the trash", dueAt: new Date(Date.now() - 1000).toISOString(), nudgeAfterMinutes: 120 });
  const logger = { log() {}, error() {} };
  assert.equal((await processDueReminders({ dbPath, logger })).fired, 1);
  assert.equal((await processDueReminders({ dbPath, logger, now: new Date(Date.now() + 121 * 60 * 1000) })).nudged, 1);
  assert.equal(d._messages.size, 2);
  for (const message of d._messages.values()) {
    assert.match(message.content, /<@123>/);
    assert.deepEqual(message.allowedMentions, { parse: [], users: ["123"], repliedUser: false });
  }
});

// Minimal fake discord.js client capturing sends/edits/reactions.
function fakeDiscord() {
  const messages = new Map();
  const channels = new Map();
  const fetched = [];
  let seq = 0;
  function channelFor(channelId) {
    if (channels.has(channelId)) return channels.get(channelId);
    const localMessages = new Map();
    const channel = {
      id: channelId,
      async send(arg) {
        const id = String(++seq);
        const msg = {
          id,
          content: typeof arg === "string" ? arg : arg.content,
          files: typeof arg === "object" ? arg.files : undefined,
          allowedMentions: arg.allowedMentions,
          reactionList: [],
          removedReactions: [],
          async edit(payload) { this.content = payload.content; this.allowedMentions = payload.allowedMentions; },
          async delete() { this.deleted = true; },
          async react(e) { this.reactionList.push(e); },
          reactions: { cache: { find(predicate) {
            return msg.reactionList.map((name) => ({ emoji: { name }, users: { async remove(userId) { msg.removedReactions.push([name, userId]); } } })).find(predicate);
          } } },
        };
        messages.set(id, msg);
        localMessages.set(id, msg);
        return msg;
      },
      messages: { async fetch(id) { return localMessages.get(id); } },
    };
    channels.set(channelId, channel);
    return channel;
  }
  return {
    _channel: channelFor("C1"),
    _fetched: fetched,
    _messages: messages,
    channels: { async fetch(id) { fetched.push(id); return channelFor(id); } },
    users: { async fetch(id) { return { id, username: `user${id}`, globalName: null, bot: false }; } },
  };
}

test("toUnicode maps Slack emoji names to unicode", () => {
  assert.equal(_toUnicode("thumbsup"), "👍");
  assert.equal(_toUnicode("x"), "❌");
  assert.equal(_toUnicode("gear"), "⚙️");
  assert.equal(_toUnicode("unknown_name"), "unknown_name");
});

test("chat.postMessage sends and returns a Slack-shaped {ts}", async () => {
  const d = fakeDiscord();
  const m = createDiscordMessenger(d, { botUserId: "BOT" });
  const res = await m.chat.postMessage({ channel: "C1", text: "hello" });
  assert.ok(res.ts, "expected a ts");
  assert.equal(res.ts, res.id);
  assert.equal(d._messages.get(res.ts).content, "hello");
});

for (const failure of ["throw", "missing"]) {
  test(`failed message fetch does not cache a guessed channel (${failure})`, async () => {
    const d = fakeDiscord();
    const thread = await d.channels.fetch("THREAD");
    const message = await thread.send("original");
    const parent = await d.channels.fetch("PARENT");
    if (failure === "throw") parent.messages.fetch = async () => { throw new Error("Unknown Message"); };
    const m = createDiscordMessenger(d, { botUserId: "BOT" });
    const guessed = m.chat.update({ channel: "PARENT", ts: message.id, text: "wrong channel" });
    if (failure === "throw") await assert.rejects(guessed, /Unknown Message/);
    else await guessed;
    d._fetched.length = 0;
    await m.chat.update({ channel: "THREAD", ts: message.id, text: "correct channel" });
    assert.deepEqual(d._fetched, ["THREAD"]);
    await m.chat.update({ channel: "PARENT", thread_ts: "THREAD", ts: message.id, text: "explicit thread" });
    await m.reactions.add({ channel: "PARENT", timestamp: message.id, name: "gear" });
    assert.deepEqual(d._fetched, ["THREAD", "THREAD", "THREAD"]);
    assert.equal(message.content, "explicit thread");
    assert.deepEqual(message.reactionList, ["⚙️"]);
  });
}

test("users.info returns a Slack-shaped user record", async () => {
  const d = fakeDiscord();
  const m = createDiscordMessenger(d, { botUserId: "BOT" });
  const res = await m.users.info({ user: "325" });
  assert.equal(res.user.id, "325");
  assert.equal(res.user.is_bot, false);
  assert.equal(res.user.profile.email, null); // Discord has no email
});

test("files.uploadV2 batches twelve files and only the first batch carries content", async () => {
  const d = fakeDiscord();
  const m = createDiscordMessenger(d);
  const file_uploads = Array.from({ length: 12 }, (_, index) => ({ filename: `report-${index}.txt`, file: `STREAM-${index}` }));
  await m.files.uploadV2({ channel_id: "PARENT", thread_ts: "THREAD", file_uploads, initial_comment: "@everyone done" });
  const sent = [...d._messages.values()];
  assert.deepEqual(sent.map((msg) => msg.files.length), [10, 2]);
  assert.deepEqual(sent.map((msg) => msg.content), ["@everyone done", undefined]);
  assert.deepEqual(sent.flatMap((msg) => msg.files.map((file) => file.name)), file_uploads.map((file) => file.filename));
  for (const [index, msg] of sent.entries()) {
    assert.deepEqual(msg.allowedMentions, index === 0 ? { parse: [], users: [], repliedUser: false } : { parse: [], repliedUser: false });
    await m.reactions.add({ channel: "PARENT", timestamp: msg.id, name: "gear" });
    assert.deepEqual(msg.reactionList, ["⚙️"]);
  }
  assert.deepEqual(d._fetched, ["THREAD", "THREAD", "THREAD"]);
});

test("files.uploadV2 logs a rejected batch and still sends the next one", async () => {
  const d = fakeDiscord();
  const errors = [];
  const m = createDiscordMessenger(d, { logger: { error(line) { errors.push(line); } } });
  const originalSend = d._channel.send;
  let attempts = 0;
  d._channel.send = async (payload) => {
    if (++attempts === 1) throw new Error("batch rejected");
    return originalSend(payload);
  };
  await m.files.uploadV2({ channel_id: "C1", file_uploads: Array.from({ length: 12 }, () => ({ filename: "report.txt", file: "STREAM" })) });
  assert.equal(attempts, 2);
  assert.equal([...d._messages.values()][0].files.length, 2);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /batch rejected/);
});

test("postMessage truncates to Discord's 2000-char limit", async () => {
  const d = fakeDiscord();
  const m = createDiscordMessenger(d, { botUserId: "BOT" });
  const { ts } = await m.chat.postMessage({ channel: "C1", text: "z".repeat(5000) });
  assert.ok(d._messages.get(ts).content.length <= 2000);
});


test("messenger sends, edits, and upload comments allow only explicit user mentions", async () => {
  const d = fakeDiscord();
  const m = createDiscordMessenger(d);
  const { ts } = await m.chat.postMessage({ channel: "C1", text: "⏰ <@123> take out the trash" });
  assert.deepEqual(d._messages.get(ts).allowedMentions, { parse: [], users: ["123"], repliedUser: false });
  for (const [text, users] of [["@everyone @here <@&999>", []], ["<@!456> <@456>", ["456"]]]) {
    const post = await m.chat.postMessage({ channel: "C1", text });
    assert.deepEqual(d._messages.get(post.ts).allowedMentions, { parse: [], users, repliedUser: false });
    await m.chat.update({ channel: "C1", ts, text });
    assert.deepEqual(d._messages.get(ts).allowedMentions, { parse: [], users, repliedUser: false });
  }
  await m.files.uploadV2({ channel_id: "C1", initial_comment: "@everyone <@&999> <@123> uploaded", file_uploads: Array.from({ length: 12 }, () => ({ filename: "report.txt", file: "STREAM" })) });
  assert.deepEqual([...d._messages.values()].at(-2).allowedMentions, { parse: [], users: ["123"], repliedUser: false });
  assert.deepEqual([...d._messages.values()].at(-1).allowedMentions, { parse: [], repliedUser: false });
});

test("allowedMentionsFor deduplicates user IDs and caps the list at twenty", () => {
  const ids = Array.from({ length: 25 }, (_, index) => String(index + 1));
  assert.deepEqual(allowedMentionsFor(`<@1> <@!1> ${ids.map((id) => `<@${id}>`).join(" ")}`).users, ids.slice(0, 20));
  assert.deepEqual(allowedMentionsFor(undefined), { parse: [], users: [], repliedUser: false });
});



test("thread posts route channel-only edits, deletes, and reactions through the cache", async () => {
  const d = fakeDiscord();
  const m = createDiscordMessenger(d, { botUserId: "BOT" });
  const { ts } = await m.chat.postMessage({ channel: "PARENT", thread_ts: "THREAD", text: "first" });
  await m.chat.update({ channel: "PARENT", ts, text: "edited" });
  await m.reactions.add({ channel: "PARENT", timestamp: ts, name: "gear" });
  await m.reactions.remove({ channel: "PARENT", timestamp: ts, name: "gear" });
  await m.chat.delete({ channel: "PARENT", ts });
  assert.deepEqual(d._fetched, Array(5).fill("THREAD"));
  const msg = d._messages.get(ts);
  assert.equal(msg.content, "edited");
  assert.deepEqual(msg.reactionList, ["⚙️"]);
  assert.deepEqual(msg.removedReactions, [["⚙️", "BOT"]]);
  assert.equal(msg.deleted, true);
});

test("explicit thread targets win without caching a missing message", async () => {
  const d = fakeDiscord();
  const m = createDiscordMessenger(d);
  const { ts } = await m.chat.postMessage({ channel: "PARENT", thread_ts: "THREAD", text: "first" });
  await m.chat.update({ channel: "PARENT", thread_ts: "OTHER_THREAD", ts, text: "edited" });
  await m.reactions.add({ channel: "PARENT", timestamp: ts, name: "gear" });
  assert.deepEqual(d._fetched, ["THREAD", "OTHER_THREAD", "THREAD"]);
  assert.deepEqual(d._messages.get(ts).reactionList, ["⚙️"]);
});

for (const operation of ["update", "delete", "add", "remove"]) {
  test(`explicit ${operation} targets seed the message channel cache`, async () => {
    const d = fakeDiscord();
    const m = createDiscordMessenger(d);
    const ch = await d.channels.fetch("THREAD");
    const msg = await ch.send("outside the messenger");
    d._fetched.length = 0;
    if (operation === "update" || operation === "delete") {
      await m.chat[operation]({ channel: "PARENT", thread_ts: "THREAD", ts: msg.id, text: "edited" });
    } else {
      await m.reactions[operation]({ channel: "PARENT", thread_ts: "THREAD", timestamp: msg.id, name: "gear" });
    }
    await m.reactions.add({ channel: "PARENT", timestamp: msg.id, name: "eyes" });
    assert.deepEqual(d._fetched, ["THREAD", "THREAD"]);
    assert.ok(msg.reactionList.includes("👀"));
  });
}

test("unknown message IDs fall back to channel and cache that target", async () => {
  const d = fakeDiscord();
  const m = createDiscordMessenger(d);
  const ch = await d.channels.fetch("CHANNEL");
  const msg = await ch.send("outside the messenger");
  d._fetched.length = 0;
  await m.reactions.add({ channel: "CHANNEL", timestamp: msg.id, name: "gear" });
  await m.chat.update({ channel: "OTHER", ts: msg.id, text: "edited" });
  assert.deepEqual(d._fetched, ["CHANNEL", "CHANNEL"]);
  assert.equal(msg.content, "edited");
});

test("message channel cache evicts the oldest entry beyond 500 messages", async () => {
  const d = fakeDiscord();
  const m = createDiscordMessenger(d);
  const ids = [];
  for (let index = 0; index < 501; index += 1) {
    const { ts } = await m.chat.postMessage({ channel: "PARENT", thread_ts: "THREAD", text: "example" });
    ids.push(ts);
  }
  d._fetched.length = 0;
  await m.reactions.add({ channel: "PARENT", timestamp: ids[1], name: "gear" });
  await m.reactions.add({ channel: "PARENT", timestamp: ids[500], name: "gear" });
  await m.reactions.add({ channel: "PARENT", timestamp: ids[0], name: "gear" });
  assert.deepEqual(d._fetched, ["THREAD", "THREAD", "PARENT"]);
  assert.deepEqual(d._messages.get(ids[0]).reactionList, []);
});
