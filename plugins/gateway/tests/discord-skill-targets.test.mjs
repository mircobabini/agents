import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { start } from "../src/runtime/skills/runner.js";
import { handleReaction } from "../src/runtime/skills/reactions.js";
import { getJobs, getPending } from "../src/runtime/skills/registry.js";
import { createDiscordMessenger } from "../src/platforms/discord/messenger.js";
import { registerWorkerKind } from "../src/runtime/skills/workers/index.js";

let worker;
registerWorkerKind("example-discord-worker", class extends EventEmitter {
  constructor() { super(); worker = this; }
  async start() {}
  async kill() { return false; }
});

function setup(t) {
  const posts = [];
  const updates = [];
  const reactions = [];
  const reactionCalls = [];
  const edits = [];
  const timers = [];
  t.mock.method(globalThis, "setInterval", (callback) => {
    timers.push(callback);
    return { unref() {} };
  });
  t.mock.method(globalThis, "clearInterval", () => {});
  const deployment = {
    memory: { enabled: false },
    skills: { home: fileURLToPath(new URL(".", import.meta.url)) },
    acl: { permission_levels: { admin: { skills: { enabled: true, allowed: ["*"] } } } },
  };
  const channels = new Map();
  let sequence = 108;
  const discordClient = {
    users: { async fetch() { return { id: "901", username: "Example User" }; } },
    channels: { async fetch(channelId) {
      if (!channels.has(channelId)) {
        const messages = new Map();
        channels.set(channelId, {
          async send(payload) {
            const msg = {
              id: String(++sequence),
              async edit(content) { edits.push({ channelId, messageId: msg.id, content }); },
              async react(name) { reactions.push(["add", { channelId, messageId: msg.id, name }]); },
              reactions: { cache: { find(predicate) {
                const reaction = { emoji: { name: "⚙️" }, users: { async remove(userId) { reactions.push(["remove", { channelId, messageId: msg.id, userId }]); } } };
                return predicate(reaction) ? reaction : undefined;
              } } },
            };
            messages.set(msg.id, msg);
            return msg;
          },
          messages: { async fetch(messageId) { return messages.get(messageId); } },
        });
      }
      return channels.get(channelId);
    } },
  };
  const client = createDiscordMessenger(discordClient, { botUserId: "900" });
  for (const [surface, method, calls] of [["chat", "postMessage", posts], ["chat", "update", updates], ["reactions", "add", reactionCalls], ["reactions", "remove", reactionCalls]]) {
    const original = client[surface][method];
    t.mock.method(client[surface], method, async (payload) => {
      calls.push(payload);
      return original(payload);
    });
  }
  t.after(async () => {
    if (worker) {
      worker.emit("stdout", "Example result");
      worker.emit("close", 0);
      await new Promise((resolve) => setImmediate(resolve));
      worker = null;
    }
    getJobs().clear();
    getPending().clear();
  });
  return { deployment, client, posts, updates, reactions, reactionCalls, edits, timers };
}

const frontmatter = { worker: "example-discord-worker", cache: "false" };

test("skill progress sends and edits retain the thread target", async (t) => {
  const { deployment, client, posts, updates, edits, timers } = setup(t);
  await start({ deployment, client, userId: "901", channelId: "99", threadTs: "100", skillName: "example-skill", frontmatter, body: "Produce the report.", platform: "discord" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posts[0].thread_ts, "100");
  await timers[0]();
  assert.equal(updates[0].channel, "99");
  assert.equal(Object.hasOwn(updates[0], "thread_ts"), false);
  assert.equal(updates[0].ts, "109");
  assert.equal(edits[0].channelId, "100");
  assert.equal(edits[0].messageId, "109");
});

test("skill confirmation adds and removes progress reactions in the stored thread", async (t) => {
  const { deployment, client, posts, reactions, reactionCalls } = setup(t);
  await client.chat.postMessage({ channel: "99", thread_ts: "100", text: "Confirm the example skill" });
  getPending().set("109", {
    userId: "901", channelId: "99", threadTs: "100", skillName: "example-skill",
    expiresAt: Date.now() + 60000, params: {}, frontmatter, body: "Produce the report.", platform: "discord",
  });
  assert.equal(await handleReaction({ deployment, client, userId: "901", ackTs: "109", channelId: "99", threadTs: "other", emoji: "thumbsup", platform: "discord", adminId: "901" }), true);
  worker.emit("stdout", "Example result");
  worker.emit("close", 0);
  await new Promise((resolve) => setImmediate(resolve));
  worker = null;
  assert.ok(posts.some((p) => p.thread_ts === "100" && p.text === "Running `example-skill`."), "confirm announces the run in the thread");
  assert.deepEqual(reactionCalls, Array(2).fill({ channel: "99", timestamp: "109", name: "gear" }));
  assert.deepEqual(reactions, [
    ["add", { channelId: "100", messageId: "109", name: "⚙️" }],
    ["remove", { channelId: "100", messageId: "109", userId: "900" }],
  ]);
});
