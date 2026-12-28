import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackWorkspaceClient } from "../src/platforms/slack/workspace-client.js";
import { DiscordClient } from "../src/platforms/discord/client.js";
import { AndroidChannelClient } from "../src/platforms/android/client.js";
import { normalizeAndroidConfig } from "../src/platforms/android/config.js";

// Attached-file prose is inlined into `text` for the model, but memory recall must see only
// what the person typed (`userText`), or recall runs on kilobytes of document text.
const DOCUMENT = "Synthetic quarterly notes. ".repeat(40);
const logger = { log() {}, warn() {}, error() {} };

function stubFetch(t) {
  t.mock.method(globalThis, "fetch", async () => new Response(DOCUMENT, { headers: { "Content-Type": "text/plain" } }));
}

test("Slack passes only the typed message as userText when a file is attached", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-text-slack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  stubFetch(t);
  const turns = [];
  const ws = new SlackWorkspaceClient({
    deployment: { identity: { assistant_name: "Botley" }, deployment: { name: "test" }, history: { db_path: join(dir, "h.db") } },
    workspace: "acme", botToken: "xoxb-test", appToken: "xapp-test", logger,
    turnHandler: async (args) => { turns.push(args); return { text: "ok" }; },
  });
  ws.workspaceId = "T_ACME";
  ws.botUserId = "U0BOTLEY1";
  const client = {
    auth: { test: async () => ({ ok: true, user_id: "U0BOTLEY1" }) },
    users: { info: async ({ user }) => ({ ok: true, user: { id: user, name: "alice", real_name: "Alice", profile: { email: "alice@example.com" } } }) },
    conversations: { info: async ({ channel }) => ({ ok: true, channel: { id: channel, name: "general" } }), replies: async () => ({ ok: true, messages: [] }), history: async () => ({ ok: true, messages: [] }) },
    chat: { postMessage: async () => ({ ok: true, ts: "9.1" }), update: async () => ({ ok: true }), delete: async () => ({ ok: true }) },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
  };
  const event = { type: "app_mention", channel: "C_GENERAL", channel_type: "channel", user: "U0ALICE01", ts: "1763300000.000100", text: "<@U0BOTLEY1> summarize this",
    files: [{ id: "F1", name: "notes.txt", mimetype: "text/plain", size: DOCUMENT.length, url_private: "https://files.slack.com/notes.txt" }] };
  await ws.processMessage({ event, client, say: async () => ({ ts: "9.9" }), forceReply: false });
  assert.equal(turns.length, 1);
  assert.match(turns[0].text, /Synthetic quarterly notes/);
  assert.match(turns[0].userText, /summarize this/);
  assert.doesNotMatch(turns[0].userText, /Synthetic quarterly notes|Attached file/);
});

test("Discord passes only the typed message as userText when a file is attached", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-text-discord-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  stubFetch(t);
  const turns = [];
  const channel = {
    id: "100", name: "Example thread", parent: { id: "99", name: "general" }, isThread() { return true; },
    messages: { async fetch() { return new Map(); } }, async sendTyping() {},
    async send() { return { id: "109", async edit() {}, async delete() {} }; },
  };
  const client = new DiscordClient({
    deployment: { history: { db_path: join(dir, "h.db") }, profiles: { defaults: { chat: {} } } },
    adminId: "999", logger,
    turnHandler: async (args) => { turns.push(args); return { text: "ok", toolsUsed: [] }; },
  });
  client.botUserId = "900";
  client.threadWatcher = { registerThread() {} };
  const attachment = { id: "a1", name: "notes.txt", contentType: "text/plain", size: DOCUMENT.length, url: "https://files.example.test/notes.txt" };
  await client.processMessage({
    id: "102", guildId: "acme", channelId: "100", channel,
    author: { id: "901", username: "Example User" }, content: "<@900> summarize this",
    attachments: new Map([["a1", attachment]]), mentions: { users: new Map([["900", { username: "Assistant" }]]) },
  });
  assert.equal(turns.length, 1);
  assert.match(turns[0].text, /Synthetic quarterly notes/);
  assert.match(turns[0].userText, /summarize this/);
  assert.doesNotMatch(turns[0].userText, /Synthetic quarterly notes|Attached file/);
});

test("Android queues the typed message as userText beside the files block", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "user-text-android-"));
  const turns = [];
  const deployment = {
    identity: { assistant_name: "Botley" }, history: { enabled: true, db_path: join(dir, "messages.db") },
    people: { owner: { emails: ["owner@example.com"], admin: true } }, profiles: { defaults: { admin: { label: "admin" }, chat: { label: "chat" } } },
  };
  const secret = "test-secret-0123456789abcdef";
  const client = new AndroidChannelClient({
    deployment, logger,
    settings: { ...normalizeAndroidConfig({ enabled: true, secret, person: "owner" }, { historyDbPath: deployment.history.db_path }), port: 0 },
    turnHandler: async (args) => { turns.push(args); return { text: "ok" }; },
  });
  await client.start();
  t.after(async () => { await client.stop(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${client.server.address().port}/chat`;
  const auth = { Authorization: `Bearer ${secret}` };
  const thread = (await (await fetch(`${base}/threads`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "{}" })).json()).thread;
  const uploaded = await (await fetch(`${base}/threads/${thread.id}/attachments`, { method: "POST", headers: { ...auth, "Content-Type": "text/plain", "X-Filename": "notes.txt" }, body: DOCUMENT })).json();
  await fetch(`${base}/threads/${thread.id}/messages`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "summarize this", attachment_ids: [uploaded.attachment.id], wait: true }),
  });
  assert.equal(turns.length, 1);
  assert.match(turns[0].text, /Synthetic quarterly notes/);
  assert.equal(turns[0].userText, "summarize this");
});
