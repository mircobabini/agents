import test from "node:test";
import assert from "node:assert/strict";

import {
  GENERIC_BRIDGE_ERROR,
  createSlackBridgeIo,
  normalizeSlackBridgeEvent,
  resolveSessionBridgeIdentity,
} from "../src/platforms/slack/session-bridge-seam.js";

const deployment = {
  people: {
    owner: {
      admin: true,
      emails: ["not-used@example.invalid"],
      slack_ids: { configured: "UADMIN123" },
    },
    member: { admin: false, slack_ids: { configured: "UMEMBER1" } },
    admins: [{ slack_id: "ULEGACY1" }],
  },
  platforms: { slack: {} },
};

function slackClient() {
  const calls = [];
  return {
    calls,
    chat: {
      async postMessage(input) { calls.push(["post", input]); return { ts: "1770000001.1" }; },
      async update(input) { calls.push(["update", input]); return { ts: input.ts }; },
    },
  };
}

async function importRuntime(t, modulePath) {
  try {
    return await import(modulePath);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    t.skip("gateway runtime dependencies are not installed in this worktree");
    return null;
  }
}

test("identity proof uses only the exact workspace-scoped canonical admin mapping", () => {
  assert.deepEqual(resolveSessionBridgeIdentity(deployment, "configured", "UADMIN123"), {
    userId: "UADMIN123",
    personId: "owner",
    canonicalAdmin: true,
    source: "people.slack_ids",
  });
  for (const [workspace, userId] of [
    ["other", "UADMIN123"],
    ["configured", "UMEMBER1"],
    ["configured", "ULEGACY1"],
    ["configured", "not-used@example.invalid"],
  ]) {
    assert.equal(resolveSessionBridgeIdentity(deployment, workspace, userId).canonicalAdmin, false);
  }
});

test("normalization uses the canonical team id and strips Slack file URLs", () => {
  const event = normalizeSlackBridgeEvent({
    channel: "DCHANNEL1",
    ts: "1770000000.1",
    user: "UADMIN123",
    text: "hello",
    files: [{ id: "F1", name: "note.txt", mimetype: "text/plain", size: 4, url_private: "https://private.invalid/secret" }],
  }, { workspaceId: "TTEAM123", isDm: true });
  assert.equal(event.threadTs, event.ts);
  assert.equal(event.workspaceId, "TTEAM123");
  assert.deepEqual(event.attachments, [{ providerFileId: "F1", filename: "note.txt", mime: "text/plain", size: 4 }]);
  assert.doesNotMatch(JSON.stringify(event), /private|secret/);
});

test("Slack IO is pinned and fallback text cannot activate mentions or unfurls", async () => {
  const client = slackClient();
  const io = createSlackBridgeIo(client, { channelId: "DCHANNEL1", threadTs: "1770000000.1", botUserId: "UBOT1" });
  await io.postMessage({ text: "<@UEXAMPLE> https://untrusted.invalid" });
  await io.updateMessage({ ts: "1770000001.1", text: "updated" });
  assert.deepEqual(client.calls, [
    ["post", {
      channel: "DCHANNEL1",
      thread_ts: "1770000000.1",
      text: "<@UEXAMPLE> https://untrusted.invalid",
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
    }],
    ["update", {
      channel: "DCHANNEL1",
      ts: "1770000001.1",
      text: "updated",
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
    }],
  ]);
  await assert.rejects(
    io.updateMessage({ ts: "1770000999.9", text: "not ours" }),
    /only messages posted/,
  );
});

test("persisted update targets require fresh pinned-thread bot ownership proof", async () => {
  const client = slackClient();
  client.conversations = {
    async replies() {
      return {
        messages: [
          { ts: "1770000010.1", thread_ts: "1770000000.1", user: "UBOT1" },
          { ts: "1770000011.1", thread_ts: "1770000000.1", user: "UOTHER1" },
          { ts: "1770000012.1", thread_ts: "1770000999.9", user: "UBOT1" },
        ],
      };
    },
  };
  const io = createSlackBridgeIo(client, {
    channelId: "DCHANNEL1",
    threadTs: "1770000000.1",
    botUserId: "UBOT1",
  });
  await io.adoptMessage({ ts: "1770000010.1" });
  await io.updateMessage({ ts: "1770000010.1", text: "restored status" });
  await assert.rejects(io.adoptMessage({ ts: "1770000011.1" }), /not an owned message/);
  await assert.rejects(io.adoptMessage({ ts: "1770000012.1" }), /not an owned message/);
  await assert.rejects(io.adoptMessage({ ts: "not-a-ts" }), /target is invalid/);
  assert.equal(client.calls.at(-1)[1].ts, "1770000010.1");
});

test("direct handled ingress returns before normal Slack processing", async (t) => {
  const runtime = await importRuntime(t, "../src/platforms/slack/workspace-client.js");
  if (!runtime) return;
  const { SlackWorkspaceClient } = runtime;
  const client = slackClient();
  let received;
  const workspace = new SlackWorkspaceClient({
    deployment,
    workspace: "configured",
    botToken: "test",
    appToken: "test",
    sessionBridge: {
      async routeInbound(input) { received = input; return { handled: true }; },
    },
  });
  workspace.workspaceId = "TTEAM123";
  await workspace.processMessage({
    event: { channel: "DCHANNEL1", channel_type: "im", ts: "1770000000.1", user: "UADMIN123", text: "!session status" },
    client,
    say() { throw new Error("normal output must not run"); },
    forceReply: false,
  });
  assert.equal(received.identity.canonicalAdmin, true);
  assert.equal(received.event.threadTs, "1770000000.1");
  assert.deepEqual(client.calls, []);
});

test("bridge failures fail closed with a bounded generic reply", async (t) => {
  const runtime = await importRuntime(t, "../src/platforms/slack/workspace-client.js");
  if (!runtime) return;
  const { SlackWorkspaceClient } = runtime;
  const client = slackClient();
  const workspace = new SlackWorkspaceClient({
    deployment,
    workspace: "configured",
    botToken: "test",
    appToken: "test",
    logger: { error() {} },
    sessionBridge: { async routeInbound() { throw new Error("private internal detail"); } },
  });
  workspace.workspaceId = "TTEAM123";
  await workspace.processMessage({
    event: { channel: "DCHANNEL1", channel_type: "im", ts: "1770000000.1", user: "UADMIN123", text: "hello" },
    client,
    say() { throw new Error("normal output must not run"); },
    forceReply: false,
  });
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0][1].text, GENERIC_BRIDGE_ERROR);
  assert.doesNotMatch(client.calls[0][1].text, /private internal/);
});

test("unrelated bridge ingress falls through to the existing mention gate", async (t) => {
  const runtime = await importRuntime(t, "../src/platforms/slack/workspace-client.js");
  if (!runtime) return;
  const { SlackWorkspaceClient } = runtime;
  let called = 0;
  const workspace = new SlackWorkspaceClient({
    deployment,
    workspace: "configured",
    botToken: "test",
    appToken: "test",
    sessionBridge: { async routeInbound() { called += 1; return { handled: false }; } },
  });
  workspace.workspaceId = "TTEAM123";
  await workspace.processMessage({
    event: { channel: "CPUBLIC1", channel_type: "channel", ts: "1770000000.1", user: "UOTHER1", text: "ordinary" },
    client: slackClient(),
    say() {},
    forceReply: false,
  });
  assert.equal(called, 1);
});

test("an absent bridge preserves the existing unmentioned-channel path", async (t) => {
  const runtime = await importRuntime(t, "../src/platforms/slack/workspace-client.js");
  if (!runtime) return;
  const { SlackWorkspaceClient } = runtime;
  const workspace = new SlackWorkspaceClient({
    deployment,
    workspace: "configured",
    botToken: "test",
    appToken: "test",
  });
  workspace.workspaceId = "TTEAM123";
  const client = slackClient();
  await workspace.processMessage({
    event: { channel: "CPUBLIC1", channel_type: "channel", ts: "1770000000.1", user: "UOTHER1", text: "ordinary" },
    client,
    say() { throw new Error("unmentioned channel output must not run"); },
    forceReply: false,
  });
  assert.deepEqual(client.calls, []);
});

test("bound watcher delegates before latest-bot and response heuristics", async (t) => {
  const runtime = await importRuntime(t, "../src/platforms/slack/thread-watcher.js");
  if (!runtime) return;
  const { SlackThreadWatcher } = runtime;
  const client = slackClient();
  client.conversations = {
    async replies(input) {
      if (input.cursor) return { messages: [], response_metadata: {} };
      return {
        messages: [
          { ts: "1770000000.1", user: "UADMIN123", text: "root" },
          { thread_ts: "1770000000.1", ts: "1770000001.1", bot_id: "B1", text: "latest bot" },
        ],
        response_metadata: { next_cursor: "next" },
      };
    },
  };
  let delegated;
  const bridge = {
    async hasBinding(conversation) {
      assert.equal(conversation.threadId, "1770000000.1");
      return true;
    },
    async routeWatchedThread(input) {
      delegated = input;
      const initial = await input.fetchReplies();
      assert.equal(initial.messages.length, 1);
      assert.equal(initial.messages[0].channelId, 'CPUBLIC1');
      assert.equal(initial.messages[0].threadTs, '1770000000.1');
      assert.equal(initial.messages[0].userId, 'UADMIN123');
      const page = await input.fetchReplies({ cursor: "next", limit: 20 });
      assert.deepEqual(page, { messages: [], nextCursor: null });
    },
  };
  const watcher = new SlackThreadWatcher({
    deployment: { ...deployment, history: {} },
    slackClient: client,
    botUserId: "UBOT1",
    botToken: "test",
    workspace: "configured",
    workspaceId: "TTEAM123",
    sessionBridge: bridge,
    logger: { error() {} },
    helpers: {},
  });
  watcher.scheduleNextCheck = () => {};
  await watcher.checkThread({
    status: "active",
    channel_id: "CPUBLIC1",
    thread_ts: "1770000000.1",
    workspace: "configured",
  });
  assert.equal(delegated.conversation.scope, "public_thread");
  assert.equal(delegated.resolveIdentity("UADMIN123").canonicalAdmin, true);
});

test("adapter retains the optional service for per-workspace propagation", async (t) => {
  const runtime = await importRuntime(t, "../src/platforms/slack/adapter.js");
  if (!runtime) return;
  const { SlackGatewayAdapter } = runtime;
  const sessionBridge = {};
  const adapter = new SlackGatewayAdapter({ deployment, sessionBridge });
  assert.equal(adapter.sessionBridge, sessionBridge);
});
