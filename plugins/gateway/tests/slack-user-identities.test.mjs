import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSlackWorkspaces } from "../src/platforms/slack/config.js";
import { SlackUserIdentities, turnClient } from "../src/platforms/slack/user-identities.js";
import { SlackWorkspaceClient } from "../src/platforms/slack/workspace-client.js";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const quiet = { log() {}, warn() {}, error() {} };

// A fake Slack client: `readable` is the set of channels this token is a member of.
function fakeClient({ auth = { ok: true, user_id: "U_HELPER", user: "helper" }, readable = [], calls = [] } = {}) {
  return {
    calls,
    auth: { test: async () => { if (auth instanceof Error) throw auth; return auth; } },
    conversations: {
      history: async ({ channel }) => {
        calls.push(`history:${channel}`);
        if (readable.includes(channel)) return { ok: true, messages: [] };
        const err = new Error("An API error occurred: channel_not_found");
        err.data = { ok: false, error: "channel_not_found" };
        throw err;
      },
    },
    users: { info: async () => ({ ok: true, user: { id: "U_REQ", real_name: "from-this-client" } }) },
    chat: { postMessage: async (args) => { calls.push(`post:${args.channel}`); return { ok: true, ts: "2.000" }; } },
  };
}

async function makeIdentities({ bot = fakeClient({ readable: ["D_BOT"] }), helperReadable = ["D_HELPER"], now } = {}) {
  const helper = fakeClient({ readable: helperReadable });
  const identities = new SlackUserIdentities({
    identities: [{ token: "xoxp-helper", name: "Helper" }],
    botClient: bot,
    botUserId: "U_BOT",
    createClient: () => helper,
    workspace: "test-workspace",
    logger: quiet,
    ...(now ? { now } : {}),
  });
  await identities.start();
  return { identities, bot, helper };
}

test("config: user_identities resolve per workspace and in the legacy shape", () => {
  process.env.TEST_HELPER_USER_TOKEN = "xoxp-from-env";
  try {
    const [ws] = normalizeSlackWorkspaces({
      workspaces: [{
        id: "test-workspace",
        bot_token: "xoxb-test",
        app_token: "xapp-test",
        user_identities: [
          { token_env: "TEST_HELPER_USER_TOKEN", name: "Helper" },
          { token: "xoxp-inline" },
          { token_env: "TEST_UNSET_USER_TOKEN" },
          null,
        ],
      }],
    });
    assert.deepEqual(ws.user_identities, [
      { token: "xoxp-from-env", name: "Helper" },
      { token: "xoxp-inline", name: "" },
    ]);

    const [legacy] = normalizeSlackWorkspaces({
      workspace: "test-workspace",
      bot_token: "xoxb-test",
      app_token: "xapp-test",
      user_identities: [{ token_env: "TEST_HELPER_USER_TOKEN" }],
    });
    assert.deepEqual(legacy.user_identities, [{ token: "xoxp-from-env", name: "" }]);

    const [none] = normalizeSlackWorkspaces({ workspace: "test-workspace", bot_token: "b", app_token: "a" });
    assert.deepEqual(none.user_identities, []);
  } finally {
    delete process.env.TEST_HELPER_USER_TOKEN;
  }
});

test("start: bot tokens and refused tokens are skipped, never fatal", async () => {
  const clients = {
    "xoxp-good": fakeClient(),
    "xoxb-bot": fakeClient({ auth: { ok: true, user_id: "U_BOT", bot_id: "B_BOT" } }),
    "xoxp-revoked": fakeClient({ auth: Object.assign(new Error("invalid_auth"), { data: { error: "invalid_auth" } }) }),
  };
  const identities = new SlackUserIdentities({
    identities: Object.keys(clients).map((token) => ({ token })),
    botClient: fakeClient(),
    createClient: (token) => clients[token],
    logger: quiet,
  });
  const ready = await identities.start();
  assert.deepEqual(ready.map((identity) => identity.userId), ["U_HELPER"]);
  assert.equal(ready[0].name, "helper");
});

test("route: without identities every event stays on the bot, with no API call", async () => {
  const bot = fakeClient();
  const identities = new SlackUserIdentities({ identities: [], botClient: bot, createClient: () => fakeClient(), logger: quiet });
  await identities.start();
  assert.deepEqual(await identities.route({ channel_type: "im", channel: "D_ANY", user: "U_REQ" }), { kind: "bot" });
  assert.deepEqual(bot.calls, []);
});

test("route: channel messages without an identity mention stay on the bot, with no API call", async () => {
  const { identities, bot, helper } = await makeIdentities();
  const calls = helper.calls.length;
  assert.deepEqual(await identities.route({ channel_type: "channel", channel: "C_TEST_001", user: "U_REQ", text: "hello" }), { kind: "bot" });
  assert.deepEqual(await identities.route({ channel_type: "channel", channel: "C_TEST_001", user: "U_REQ", text: "<@U_BOT> hello" }), { kind: "bot" });
  assert.deepEqual(await identities.route({ channel_type: "group", channel: "C_TEST_002", user: "U_REQ", text: "<@U_OTHER> hello" }), { kind: "bot" });
  assert.deepEqual(bot.calls, []);
  assert.equal(helper.calls.length, calls);
});

test("route: a channel message that mentions the identity runs as the identity", async () => {
  const { identities, bot } = await makeIdentities();
  for (const channel_type of ["channel", "group"]) {
    const route = await identities.route({ channel_type, channel: "C_TEST_001", user: "U_REQ", thread_ts: "1.000", text: "<@U_HELPER> what did I do today?" });
    assert.equal(route.kind, "identity");
    assert.equal(route.identity.userId, "U_HELPER");
  }
  assert.deepEqual(bot.calls, []);
});

test("route: in channels the bot wins when both are mentioned, and the identity's own messages stay on the bot", async () => {
  const { identities } = await makeIdentities();
  assert.deepEqual(await identities.route({ channel_type: "channel", channel: "C_TEST_001", user: "U_REQ", text: "<@U_HELPER> <@U_BOT> hi" }), { kind: "bot" });
  assert.deepEqual(await identities.route({ channel_type: "channel", channel: "C_TEST_001", user: "U_HELPER", text: "<@U_HELPER> note to self" }), { kind: "bot" });
});

test("route: the bot's own DM stays on the bot, checked once per channel", async () => {
  const { identities, bot, helper } = await makeIdentities();
  const event = { channel_type: "im", channel: "D_BOT", user: "U_REQ" };
  assert.deepEqual(await identities.route(event), { kind: "bot" });
  assert.deepEqual(await identities.route(event), { kind: "bot" });
  assert.deepEqual(bot.calls, ["history:D_BOT"]);
  assert.deepEqual(helper.calls, []);
});

test("route: a DM to the identity runs as the identity", async () => {
  const { identities } = await makeIdentities();
  const route = await identities.route({ channel_type: "im", channel: "D_HELPER", user: "U_REQ" });
  assert.equal(route.kind, "identity");
  assert.equal(route.identity.userId, "U_HELPER");
  assert.equal(route.identity.token, "xoxp-helper");
});

test("route: the identity's own messages never start a turn", async () => {
  const { identities } = await makeIdentities();
  const route = await identities.route({ channel_type: "im", channel: "D_HELPER", user: "U_HELPER" });
  assert.equal(route.kind, "ignore");
});

test("route: a DM of neither the bot nor an identity is ignored, and re-checked after the TTL", async () => {
  let clock = 0;
  const { identities, bot } = await makeIdentities({ now: () => clock });
  const event = { channel_type: "im", channel: "D_OTHER_PEOPLE", user: "U_REQ" };
  assert.equal((await identities.route(event)).kind, "ignore");
  assert.equal((await identities.route(event)).kind, "ignore");
  assert.deepEqual(bot.calls, ["history:D_OTHER_PEOPLE"]);
  clock = 11 * 60 * 1000;
  assert.equal((await identities.route(event)).kind, "ignore");
  assert.deepEqual(bot.calls, ["history:D_OTHER_PEOPLE", "history:D_OTHER_PEOPLE"]);
});

test("turnClient: user lookups go through the bot, everything else through the identity", async () => {
  const identity = fakeClient({ readable: ["D_HELPER"] });
  const bot = fakeClient();
  bot.users = { info: async () => ({ ok: true, user: { id: "U_REQ", real_name: "from-bot" } }) };
  const client = turnClient(identity, bot);
  assert.equal((await client.users.info({ user: "U_REQ" })).user.real_name, "from-bot");
  await client.chat.postMessage({ channel: "D_HELPER", text: "hi" });
  assert.deepEqual(identity.calls, ["post:D_HELPER"]);
});

function workspaceWith(route) {
  const workspace = new SlackWorkspaceClient({
    deployment: {},
    workspace: "test-workspace",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: quiet,
  });
  workspace.userIdentities = { route: async () => route };
  const calls = [];
  workspace.processMessage = async (args) => { calls.push(args); };
  return { workspace, calls };
}

test("onMessage: an identity DM is processed with the identity's client and reply path", async () => {
  const helper = fakeClient();
  const identity = { userId: "U_HELPER", name: "Helper", token: "xoxp-helper", client: helper };
  const { workspace, calls } = workspaceWith({ kind: "identity", identity });
  const botClient = fakeClient();
  const event = { channel_type: "im", channel: "D_HELPER", user: "U_REQ", ts: "1.000", text: "hello" };
  await workspace.onMessage({ event, client: botClient, say: async () => { throw new Error("bot say must not be used"); } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].client, helper);
  assert.equal(calls[0].identity, identity);
  await calls[0].say({ text: "reply", thread_ts: "1.000" });
  assert.deepEqual(helper.calls, ["post:D_HELPER"]);
  assert.deepEqual(botClient.calls, []);
});

test("onMessage: ignored events never reach processMessage; bot events are unchanged", async () => {
  const ignored = workspaceWith({ kind: "ignore", reason: "test" });
  await ignored.workspace.onMessage({ event: { channel: "D_X", ts: "1.0" }, client: fakeClient(), say: async () => {} });
  assert.equal(ignored.calls.length, 0);

  const bot = workspaceWith({ kind: "bot" });
  const client = fakeClient();
  const say = async () => {};
  await bot.workspace.onMessage({ event: { channel: "D_BOT", ts: "1.0" }, client, say });
  assert.equal(bot.calls.length, 1);
  assert.equal(bot.calls[0].client, client);
  assert.equal(bot.calls[0].say, say);
  assert.equal(bot.calls[0].identity, undefined);
});

test("processMessage: an identity DM never enters the live-session bridge; the bot's DM still does", async () => {
  const bridgeCalls = [];
  const sessionBridge = { routeInbound: async () => { bridgeCalls.push("routeInbound"); return { handled: true }; } };
  const workspace = new SlackWorkspaceClient({
    deployment: {},
    workspace: "test-workspace",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    sessionBridge,
    logger: quiet,
  });
  workspace.workspaceId = "T_TEST_001";
  workspace.botUserId = "U_BOT";
  const event = { channel_type: "im", channel: "D_HELPER", user: "U_REQ", ts: "1700000000.000100", text: "session list" };
  const identity = { userId: "U_HELPER", name: "Helper", token: "xoxp-helper", client: fakeClient() };
  // The identity turn continues past the bridge into the normal path, which this
  // bare fixture cannot finish; only the bridge call matters here.
  await workspace.processMessage({ event, client: identity.client, say: async () => {}, forceReply: false, identity }).catch(() => {});
  assert.deepEqual(bridgeCalls, []);
  await workspace.processMessage({ event: { ...event, channel: "D_BOT" }, client: fakeClient(), say: async () => {}, forceReply: false });
  assert.deepEqual(bridgeCalls, ["routeInbound"]);
});

test("prompt: Current Context names the identity only when replying as one", () => {
  const base = { platform: "slack", permissionLevel: "admin", userName: "Requester", workspace: "test-workspace" };
  const args = { config: { identity: { assistant_name: "Assistant" }, deployment: { name: "test" } }, profile: null, memories: [], history: [] };
  const as = buildSystemPromptParts({ ...args, context: { ...base, replyingAs: { userId: "U_HELPER", name: "Helper" } } }).dynamic;
  assert.ok(as.includes("- Replying as: Helper"));
  const plain = buildSystemPromptParts({ ...args, context: base }).dynamic;
  assert.ok(!plain.includes("Replying as"));
});
