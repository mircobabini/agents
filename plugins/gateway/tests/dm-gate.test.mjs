import { test } from "node:test";
import assert from "node:assert/strict";
import { isDmAllowed, isToolAllowed, resolveAcl, slackChannelVisibility } from "../src/runtime/acl.js";
import { SlackWorkspaceClient } from "../src/platforms/slack/workspace-client.js";

const deployment = {
  acl: {
    profiles: {
      staff: { tools: { enabled: true, allow: ["search_docs", "search_tickets"] } },
      visitor: { tools: { enabled: true, allow: ["search_docs"] } },
    },
    workspaces: {
      acme: {
        default_group: "visitor",
        dms: { allowed_profiles: ["staff"], refusal_message: "Ask in #help." },
        channel_types: { public: { deny_tools: ["search_tickets"] } },
      },
    },
  },
  people: {
    slack_users: { by_email: { "staff@example.com": "staff" } },
    boss: { emails: ["boss@example.com"], admin: true },
  },
};

test("isDmAllowed lets admins and allowed profiles through", () => {
  assert.equal(isDmAllowed(deployment, "acme", { permissionLevel: "chat", profileName: "staff" }), true);
  assert.equal(isDmAllowed(deployment, "acme", { permissionLevel: "admin", profileName: "admin" }), true);
  assert.equal(isDmAllowed(deployment, "acme", { permissionLevel: "visitor", profileName: "visitor" }), false);
});

test("isDmAllowed allows everyone when the workspace sets no DM policy", () => {
  assert.equal(isDmAllowed(deployment, "other", { permissionLevel: "chat", profileName: "chat" }), true);
});

test("slackChannelVisibility maps Slack channel types and treats unknown as public", () => {
  assert.equal(slackChannelVisibility("im"), "dm");
  assert.equal(slackChannelVisibility("mpim"), "group_dm");
  assert.equal(slackChannelVisibility("group"), "private");
  assert.equal(slackChannelVisibility("channel"), "public");
  assert.equal(slackChannelVisibility(undefined), "public");
});

test("channel_types deny_tools narrows a profile in public channels only", () => {
  const resolve = (channelVisibility) => resolveAcl({
    deployment,
    context: { workspace: "acme", permissionLevel: "chat", channelVisibility },
    profileName: "staff",
    profile: {},
  });
  assert.equal(isToolAllowed("search_tickets", resolve("public")), false);
  assert.equal(isToolAllowed("search_docs", resolve("public")), true);
  assert.equal(isToolAllowed("search_tickets", resolve("dm")), true);
  assert.equal(isToolAllowed("search_tickets", resolve(undefined)), false);
});

function makeWorkspace() {
  const logs = [];
  const ws = new SlackWorkspaceClient({
    deployment,
    workspace: "acme",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    sharedSettings: {},
    logger: { log: (m) => logs.push(m), warn() {}, error() {} },
  });
  ws.botUserId = "UBOT";
  return ws;
}

function makeSlackApi(email) {
  const posted = [];
  return {
    posted,
    chat: { postMessage: async (args) => { posted.push(args); return { ok: true, ts: "2.000" }; } },
    users: { info: async ({ user }) => ({ user: { id: user, real_name: "Someone", profile: { email } } }) },
    conversations: { info: async () => { throw new Error("should not resolve channel for a refused DM"); } },
  };
}

test("a DM from a visitor gets the refusal and never reaches the turn", async () => {
  const ws = makeWorkspace();
  const api = makeSlackApi("visitor@example.com");
  ws.notifyAdminOfDM = async () => { throw new Error("admin should not be notified"); };
  await ws.processMessage({
    event: { channel: "D1", channel_type: "im", user: "UVISITOR", text: "hi", ts: "1.000" },
    client: api,
    say: async () => {},
    forceReply: false,
  });
  assert.deepEqual(api.posted, [{ channel: "D1", text: "Ask in #help." }]);
});

test("a group DM mention from a visitor is refused in its thread", async () => {
  const ws = makeWorkspace();
  const api = makeSlackApi("visitor@example.com");
  await ws.processMessage({
    event: { channel: "G1", channel_type: "mpim", user: "UVISITOR", text: "<@UBOT> hi", ts: "1.100", thread_ts: "1.000" },
    client: api,
    say: async () => {},
    forceReply: false,
  });
  assert.deepEqual(api.posted, [{ channel: "G1", text: "Ask in #help.", thread_ts: "1.000" }]);
});

test("a DM from an allowed profile is not refused", async () => {
  const ws = makeWorkspace();
  const api = makeSlackApi("staff@example.com");
  // The admin DM notice comes right after the gate, so reaching it proves the DM passed.
  let passedGate = false;
  ws.notifyAdminOfDM = async () => { passedGate = true; };
  // No history db in the test deployment, so the turn stops at session setup.
  await assert.rejects(
    ws.processMessage({
      event: { channel: "D2", channel_type: "im", user: "USTAFF", text: "hi", ts: "1.000" },
      client: api,
      say: async () => {},
      forceReply: false,
    }),
    /history\.db_path is required/,
  );
  assert.equal(passedGate, true);
  assert.equal(api.posted.length, 0);
});
