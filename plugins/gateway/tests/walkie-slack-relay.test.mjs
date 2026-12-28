import test, { afterEach, mock } from "node:test";
import assert from "node:assert/strict";

import { WalkieSlackRelay } from "../src/platforms/walkie/slack-relay.js";
import { ActivityRelay } from "../src/platforms/relay.js";

const quiet = { log() {}, warn() {} };
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.ACME_RELAY_TOKEN;
  mock.timers.reset();
});

function deployment({ slackEnabled = true, workspaces = [{ id: "T_TEST_001", bot_token: "xoxb-test" }] } = {}) {
  return {
    identity: { assistant_name: "Botley" },
    platforms: { slack: { enabled: slackEnabled, workspaces } },
  };
}

// Records Slack API calls; `replies` maps an API method to its JSON response (or a function of the body).
function stubSlack(replies = {}) {
  const calls = [];
  let ts = 0;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(url).replace("https://slack.com/api/", "").split("?")[0];
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method, body, auth: init.headers?.Authorization });
    let reply = replies[method];
    if (typeof reply === "function") reply = reply(body);
    if (reply === undefined && method === "chat.postMessage") reply = { ok: true, ts: `100.${ts += 1}` };
    return { json: async () => reply ?? { ok: false, error: "unexpected_call" } };
  };
  return calls;
}

async function enabledRelay(extra = {}) {
  const relay = new WalkieSlackRelay({
    deployment: deployment(),
    relayConfig: { enabled: true, slack_workspace: "T_TEST_001", channel: "C_TEST_001", ...extra },
    logger: quiet,
  });
  await relay.init();
  return relay;
}

test("relay stays off unless relay.enabled is exactly true, and posts nothing", async () => {
  const calls = stubSlack();
  for (const enabled of [undefined, false, "true", 1]) {
    const relay = new WalkieSlackRelay({
      deployment: deployment(),
      relayConfig: { enabled, slack_workspace: "T_TEST_001", channel: "C_TEST_001" },
      logger: quiet,
    });
    await relay.init();
    await relay.relayInbound("acme", "hello");
    assert.equal(relay.enabled, false, String(enabled));
  }
  assert.equal(calls.length, 0);
});

test("token comes from the matching Slack workspace, inline or via bot_token_env", () => {
  process.env.ACME_RELAY_TOKEN = "xoxb-from-env";
  const relay = (ws, cfg = { slack_workspace: "T_TEST_002" }) =>
    new WalkieSlackRelay({ deployment: deployment({ workspaces: ws }), relayConfig: cfg, logger: quiet });

  assert.equal(relay([{ id: "T_TEST_002", bot_token: "xoxb-inline" }]).resolveToken(), "xoxb-inline");
  assert.equal(relay([{ id: "T_TEST_002", bot_token_env: "ACME_RELAY_TOKEN" }]).resolveToken(), "xoxb-from-env");
  assert.equal(relay([{ id: "T_TEST_002" }], { workspace: "T_TEST_002" }).resolveToken(), null);
  assert.equal(relay([{ id: "T_TEST_001", bot_token: "xoxb-other" }]).resolveToken(), null);
  assert.equal(relay([{ id: "T_TEST_002", bot_token: "xoxb-inline" }], {}).resolveToken(), null);
});

test("no token is used when Slack itself is disabled", async () => {
  const calls = stubSlack();
  const relay = new WalkieSlackRelay({
    deployment: deployment({ slackEnabled: false }),
    relayConfig: { enabled: true, slack_workspace: "T_TEST_001", channel: "C_TEST_001" },
    logger: quiet,
  });
  await relay.init();
  assert.equal(relay.enabled, false);
  assert.equal(calls.length, 0);
});

test("an explicit channel enables the relay without any Slack lookups", async () => {
  const calls = stubSlack();
  const relay = await enabledRelay();
  assert.equal(relay.enabled, true);
  assert.equal(relay.channelId, "C_TEST_001");
  assert.equal(calls.length, 0);
});

test("dm_email resolves the user and opens a DM as the relay target", async () => {
  const calls = stubSlack({
    "users.lookupByEmail": { ok: true, user: { id: "U_TEST_001" } },
    "conversations.open": (body) => ({ ok: body.users === "U_TEST_001", channel: { id: "D_TEST_001" } }),
  });
  const relay = await enabledRelay({ channel: undefined, dm_email: "pat+ops@example.com" });
  assert.equal(relay.enabled, true);
  assert.equal(relay.channelId, "D_TEST_001");
  assert.equal(calls[0].url, "https://slack.com/api/users.lookupByEmail?email=pat%2Bops%40example.com");
  assert.ok(calls.every((c) => c.auth === "Bearer xoxb-test"));
});

test("relay stays off when the DM user is unknown, the DM can't open, or Slack is unreachable", async () => {
  stubSlack({ "users.lookupByEmail": { ok: false, error: "users_not_found" } });
  assert.equal((await enabledRelay({ channel: undefined, dm_email: "nobody@example.com" })).enabled, false);

  stubSlack({ "users.lookupByEmail": { ok: true, user: { id: "U_TEST_001" } }, "conversations.open": { ok: false } });
  assert.equal((await enabledRelay({ channel: undefined, dm_email: "pat@example.com" })).enabled, false);

  globalThis.fetch = async () => { throw new Error("network down"); };
  assert.equal((await enabledRelay({ channel: undefined, dm_email: "pat@example.com" })).enabled, false);

  stubSlack();
  assert.equal((await enabledRelay({ channel: undefined })).enabled, false);
});

test("inbound and outbound messages name the speaker first and blockquote the text", async () => {
  const relay = await enabledRelay();
  const calls = stubSlack();
  await relay.relayInbound("acme", "status?", { sender: "acme-bot" });
  await relay.relayOutbound("acme", "all green");
  assert.equal(calls[0].body.text, "📡 *acme-bot* → *Botley*  _(#acme)_\n> status?");
  assert.equal(calls[1].body.text, "🪨 *Botley* → *acme*  _(#acme)_\n> all green");
  assert.deepEqual(
    { channel: calls[0].body.channel, unfurl_links: calls[0].body.unfurl_links, unfurl_media: calls[0].body.unfurl_media },
    { channel: "C_TEST_001", unfurl_links: false, unfurl_media: false },
  );
});

test("long messages are truncated to 3000 characters plus an ellipsis", async () => {
  const relay = await enabledRelay();
  const calls = stubSlack();
  await relay.relayInbound("acme", "x".repeat(5000));
  const quoted = calls[0].body.text.split("\n> ")[1];
  assert.equal(quoted, `${"x".repeat(3000)}…`);
});

test("messages from one peer share a thread; other peers get their own", async () => {
  const relay = await enabledRelay();
  const calls = stubSlack();
  await relay.relayInbound("acme", "one");
  await relay.relayOutbound("acme", "two");
  await relay.relayInbound("botley", "three");
  assert.equal(calls[0].body.thread_ts, undefined);
  assert.equal(calls[1].body.thread_ts, "100.1");
  assert.equal(calls[2].body.thread_ts, undefined);
});

test("a peer's thread rolls over after thread_idle_min of silence", async () => {
  mock.timers.enable({ apis: ["Date"], now: 0 });
  const relay = await enabledRelay({ thread_idle_min: 5 });
  const calls = stubSlack();
  await relay.relayInbound("acme", "one");
  mock.timers.tick(5 * 60 * 1000 - 1);
  await relay.relayInbound("acme", "two");
  mock.timers.tick(5 * 60 * 1000);
  await relay.relayInbound("acme", "three");
  assert.deepEqual(calls.map((c) => c.body.thread_ts), [undefined, "100.1", undefined]);
});

test("a failed post does not start a thread, so the next message retries top-level", async () => {
  const relay = await enabledRelay();
  let fail = true;
  const calls = stubSlack({ "chat.postMessage": () => (fail ? { ok: false, error: "ratelimited" } : { ok: true, ts: "200.1" }) });
  await relay.relayInbound("acme", "one");
  fail = false;
  await relay.relayInbound("acme", "two");
  assert.equal(calls[1].body.thread_ts, undefined);
  globalThis.fetch = async () => { throw new Error("network down"); };
  assert.equal(await relay.post("three"), null);
});

test("closing a peer thread posts a sign-off in it and starts fresh next time", async () => {
  const relay = await enabledRelay();
  const calls = stubSlack();
  await relay.closePeerThread("acme");
  assert.equal(calls.length, 0);
  await relay.relayInbound("acme", "one");
  await relay.closePeerThread("acme");
  await relay.relayInbound("acme", "two");
  assert.equal(calls[1].body.text, "⏹️ Conversation ended (sign-off)");
  assert.equal(calls[1].body.thread_ts, "100.1");
  assert.equal(calls[2].body.thread_ts, undefined);
});

test("ActivityRelay & WalkieSlackRelay support non-Slack platforms (ember) lazily with Markdown bold and <room>:<parent> threads", async () => {
  mock.timers.enable({ apis: ["Date"], now: 0 });
  let messengerCalls = [];
  let registered = false;
  let seq = 0;

  const relay = new WalkieSlackRelay({
    deployment: { identity: { assistant_name: "Botley" } },
    relayConfig: {
      enabled: true,
      platform: "ember",
      workspace: "ember-ws",
      channel: "ROOM_DM_1",
      thread_idle_min: 10,
    },
    logger: quiet,
    getMessengerImpl: (platform, workspace) => {
      assert.equal(platform, "ember");
      assert.equal(workspace, "ember-ws");
      if (!registered) return null;
      return {
        chat: {
          async postMessage(payload) {
            messengerCalls.push(payload);
            return { ok: true, ts: `msg_${++seq}`, channel: payload.channel };
          },
        },
      };
    },
  });

  // Initialize before the Ember adapter has registered its messenger (no race).
  await relay.init();
  assert.equal(relay.enabled, true);
  assert.equal(relay.channelId, "ROOM_DM_1");

  // Once Ember starts and registers, posts succeed lazily.
  registered = true;
  await relay.relayInbound("acme", "hello\nworld", { sender: "acme-bot" });
  await relay.relayOutbound("acme", "all clear", { recipient: "acme-bot" });

  assert.equal(messengerCalls.length, 2);
  assert.equal(messengerCalls[0].channel, "ROOM_DM_1");
  assert.equal(messengerCalls[0].thread_ts, undefined);
  assert.equal(messengerCalls[0].text, "📡 **acme-bot** → **Botley**  _(#acme)_\n> hello\n> world");

  assert.equal(messengerCalls[1].channel, "ROOM_DM_1");
  assert.equal(messengerCalls[1].thread_ts, "ROOM_DM_1:msg_1");
  assert.equal(messengerCalls[1].text, "🪨 **Botley** → **acme-bot**  _(#acme)_\n> all clear");

  // After idle window, starts a fresh Ember thread.
  mock.timers.tick(10 * 60 * 1000);
  await relay.relayInbound("acme", "new topic", { sender: "acme-bot" });
  assert.equal(messengerCalls[2].thread_ts, undefined);

  // ActivityRelay direct non-Slack requires channel id.
  const noChannel = new ActivityRelay({
    deployment: { identity: { assistant_name: "Botley" } },
    relayConfig: { enabled: true, platform: "ember", workspace: "ember-ws" },
    logger: quiet,
  });
  await noChannel.init();
  assert.equal(noChannel.enabled, false);
});
