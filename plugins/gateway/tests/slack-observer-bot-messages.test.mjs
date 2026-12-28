import { test } from "node:test";
import assert from "node:assert/strict";
import { SlackWorkspaceClient } from "../src/platforms/slack/workspace-client.js";

function makeWorkspace(observers) {
  const ws = new SlackWorkspaceClient({
    deployment: { people: {} },
    workspace: "acme",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    sharedSettings: {},
    logger: { log() {}, warn() {}, error() {} },
  });
  ws.botUserId = "UBOT";
  ws.observers = observers;
  return ws;
}

const api = {
  conversations: { info: async ({ channel }) => ({ channel: { name: channel === "CALERTS" ? "hosting-alerts" : "general" } }) },
  chat: { postMessage: async () => { throw new Error("a bot post must never start a turn"); } },
};

// Alertmanager's webhook: subtype bot_message, attachments only, no text.
const alertPost = {
  type: "message",
  subtype: "bot_message",
  bot_id: "BALERTMGR",
  channel: "CALERTS",
  channel_type: "channel",
  ts: "1794689847.734959",
  text: "",
  attachments: [{ color: "a30200", title: "HighCPUUsage", text: "*Alert:* HighCPUUsage\n*Host:* example.org" }],
};

test("a bot_message integration post reaches observers with its channel name", async () => {
  const seen = [];
  const ws = makeWorkspace([{ name: "watcher", onMessage: async ({ event, channelName }) => { seen.push([event.ts, channelName]); return false; } }]);
  await ws.processMessage({ event: alertPost, client: api, say: async () => {}, forceReply: false });
  assert.deepEqual(seen, [["1794689847.734959", "hosting-alerts"]]);
});

test("bot_message posts in DMs and ambient re-runs skip observers", async () => {
  let calls = 0;
  const ws = makeWorkspace([{ name: "watcher", onMessage: async () => { calls += 1; return false; } }]);
  await ws.processMessage({ event: { ...alertPost, channel: "D1", channel_type: "im" }, client: api, say: async () => {}, forceReply: false });
  await ws.processMessage({ event: alertPost, client: api, say: async () => {}, forceReply: false, ambientNote: "x" });
  assert.equal(calls, 0);
});

test("other subtypes still never reach observers", async () => {
  let calls = 0;
  const ws = makeWorkspace([{ name: "watcher", onMessage: async () => { calls += 1; return false; } }]);
  await ws.processMessage({ event: { ...alertPost, subtype: "message_changed" }, client: api, say: async () => {}, forceReply: false });
  assert.equal(calls, 0);
});

test("a throwing observer does not stop the next one", async () => {
  const order = [];
  const ws = makeWorkspace([
    { name: "boom", onMessage: async () => { order.push("boom"); throw new Error("x"); } },
    { name: "next", onMessage: async () => { order.push("next"); return true; } },
  ]);
  await ws.processMessage({ event: alertPost, client: api, say: async () => {}, forceReply: false });
  assert.deepEqual(order, ["boom", "next"]);
});

test("a bot_message that mentions the bot still never starts a turn", async () => {
  let observed = 0;
  const ws = makeWorkspace([{ name: "watcher", onMessage: async () => { observed += 1; return false; } }]);
  const say = async () => { throw new Error("a bot post must never reply"); };
  await ws.processMessage({ event: { ...alertPost, text: "<@UBOT> HighCPUUsage on example.org" }, client: api, say, forceReply: false });
  assert.equal(observed, 1);
});

test("the gateway's own bot_message posts never reach observers", async () => {
  let observed = 0;
  const ws = makeWorkspace([{ name: "watcher", onMessage: async () => { observed += 1; return false; } }]);
  ws.botId = "BSELF";
  let stored = 0;
  ws.storeSelfPost = async () => { stored += 1; };
  await ws.onMessage({ event: { ...alertPost, bot_id: "BSELF" }, client: api, say: async () => {} });
  assert.equal(observed, 0);
  assert.equal(stored, 1);
  await ws.onMessage({ event: alertPost, client: api, say: async () => {} });
  assert.equal(observed, 1);
});
