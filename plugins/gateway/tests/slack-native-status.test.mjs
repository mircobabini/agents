import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackWorkspaceClient } from "../src/platforms/slack/workspace-client.js";
import { NATIVE_STATUS_METHOD, SlackNativeStatus, nativeStatusEnabled } from "../src/platforms/slack/native-status.js";

const BOT = "U0BOTLEY1";
const ALICE = "U0ALICE01";
const dir = mkdtempSync(join(tmpdir(), "slack-native-status-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function makeDeployment(flag) {
  return {
    identity: { assistant_name: "Botley" },
    deployment: { name: "test" },
    history: { db_path: join(dir, `history-${Math.random().toString(36).slice(2)}.db`) },
    acl: { workspaces: { acme: flag === undefined ? {} : { slack_native_status: flag } } },
  };
}

function recordingLogger() {
  const warnings = [];
  return { warnings, log() {}, warn(msg) { warnings.push(String(msg)); }, error() {} };
}

// Slack client fake; `apiCall` behavior is swappable per test.
function fakeClient({ apiCall, update } = {}) {
  const calls = [];
  const posts = [];
  return {
    calls,
    posts,
    apiCall: async (method, args) => {
      calls.push({ method, ...args });
      return apiCall ? apiCall(method, args) : { ok: true, status: args.status, agent_status: args.status };
    },
    auth: { test: async () => ({ ok: true, user_id: BOT }) },
    users: { info: async ({ user }) => ({ ok: true, user: { id: user, name: "alice", real_name: "Alice", profile: { email: "alice@example.com" } } }) },
    conversations: {
      info: async ({ channel }) => ({ ok: true, channel: { id: channel, name: "general" } }),
      replies: async () => ({ ok: true, messages: [] }),
      history: async () => ({ ok: true, messages: [] }),
    },
    chat: {
      postMessage: async (msg) => { posts.push(msg); return { ok: true, ts: `9.${posts.length}` }; },
      update: update || (async () => ({ ok: true })),
      delete: async () => ({ ok: true }),
    },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
  };
}

function makeWorkspace(options = {}) {
  const { turn, sessionBridge = null, logger = recordingLogger() } = options;
  const flag = "flag" in options ? options.flag : true;
  const ws = new SlackWorkspaceClient({
    deployment: makeDeployment(flag),
    workspace: "acme",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger,
    sessionBridge,
    turnHandler: turn || (async () => ({ text: "ok" })),
  });
  ws.workspaceId = "T_ACME";
  ws.botUserId = BOT;
  return ws;
}

const channelMention = (overrides = {}) => ({ type: "app_mention", channel: "C_GENERAL", channel_type: "channel", user: ALICE, ts: "1763300000.000100", text: `<@${BOT}> hello`, ...overrides });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const statuses = (client) => client.calls.filter((c) => c.method === NATIVE_STATUS_METHOD).map((c) => c.status);

test("flag reads acl.workspaces.<ws>.slack_native_status and is off unless true", () => {
  assert.equal(nativeStatusEnabled(makeDeployment(undefined), "acme"), false);
  assert.equal(nativeStatusEnabled(makeDeployment(false), "acme"), false);
  assert.equal(nativeStatusEnabled(makeDeployment("yes"), "acme"), false);
  assert.equal(nativeStatusEnabled(makeDeployment(true), "acme"), true);
  assert.equal(nativeStatusEnabled(makeDeployment(true), "other"), false);
  assert.equal(nativeStatusEnabled({}, "acme"), false);
});

test("flag off: no status calls, reply posts as today", async () => {
  for (const flag of [undefined, false]) {
    const client = fakeClient();
    const ws = makeWorkspace({ flag });
    await ws.processMessage({ event: channelMention(), client, say: async () => ({ ts: "9.9" }), forceReply: false });
    await settle();
    assert.deepEqual(client.calls, []);
    assert.ok(client.posts.length >= 1);
  }
});

test("flag on: processing when the turn starts, active after the reply, in the reply thread", async () => {
  const client = fakeClient();
  let seenAtTurn = null;
  const ws = makeWorkspace({ turn: async () => { seenAtTurn = statuses(client); return { text: "ok" }; } });
  await ws.processMessage({ event: channelMention(), client, say: async () => ({ ts: "9.9" }), forceReply: false });
  await settle();
  assert.deepEqual(seenAtTurn, ["processing"]);
  assert.deepEqual(statuses(client), ["processing", "active"]);
  for (const call of client.calls) {
    assert.equal(call.channel_id, "C_GENERAL");
    assert.equal(call.thread_ts, "1763300000.000100");
  }
});

test("flag on: an existing channel thread uses the thread root", async () => {
  const client = fakeClient();
  const ws = makeWorkspace();
  await ws.processMessage({ event: channelMention({ ts: "1763300000.000200", thread_ts: "1763300000.000100" }), client, say: async () => ({ ts: "9.9" }), forceReply: false });
  await settle();
  assert.deepEqual(client.calls.map((c) => c.thread_ts), ["1763300000.000100", "1763300000.000100"]);
});

test("flag on: the edited tool-status line still posts alongside the native status", async () => {
  const client = fakeClient();
  const ws = makeWorkspace();
  await ws.processMessage({ event: channelMention(), client, say: async () => ({ ts: "9.9" }), forceReply: false });
  assert.equal(client.posts[0].thread_ts, "1763300000.000100");
});

const exitPaths = [
  ["turn error", async () => { throw new Error("model exploded"); }],
  ["abort", async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }],
  ["timeout finalize", async () => ({ text: "partial answer", reason: "turn_timeout" })],
  ["silent skill result", async () => ({ text: "", silent: true })],
];

for (const [name, turn] of exitPaths) {
  test(`flag on: status clears on exit path: ${name}`, async () => {
    const client = fakeClient();
    const ws = makeWorkspace({ turn });
    await ws.processMessage({ event: channelMention(), client, say: async () => ({ ts: "9.9" }), forceReply: false });
    await settle();
    assert.deepEqual(statuses(client), ["processing", "active"]);
  });
}

test("flag on: status clears when posting the reply throws", async () => {
  const client = fakeClient({ update: async () => { throw Object.assign(new Error("boom"), { data: { error: "channel_not_found" } }); } });
  const ws = makeWorkspace();
  await assert.rejects(ws.processMessage({ event: channelMention(), client, say: async () => ({ ts: "9.9" }), forceReply: false }));
  await settle();
  assert.deepEqual(statuses(client), ["processing", "active"]);
});

test("failure fallback: a rejected call leaves the reply alone, skips the clear, logs once per workspace", async () => {
  const logger = recordingLogger();
  const client = fakeClient({ apiCall: async () => { throw Object.assign(new Error("An API error occurred: unknown_method"), { code: "slack_webapi_platform_error", data: { ok: false, error: "unknown_method" } }); } });
  const ws = makeWorkspace({ logger });
  for (const ts of ["1763300000.000100", "1763300000.000300"]) {
    await ws.processMessage({ event: channelMention({ ts }), client, say: async () => ({ ts: "9.9" }), forceReply: false });
  }
  await settle();
  assert.deepEqual(statuses(client), ["processing", "processing"]);
  const statusWarnings = logger.warnings.filter((w) => w.includes("native status"));
  assert.equal(statusWarnings.length, 1);
  assert.match(statusWarnings[0], /ws=acme error=unknown_method/);
  assert.doesNotMatch(statusWarnings[0], /xoxb/);
});

test("failure fallback: an ok:false response (missing scope) counts as a failure", async () => {
  const logger = recordingLogger();
  const client = fakeClient({ apiCall: async () => ({ ok: false, error: "missing_scope", needed: "chat:write" }) });
  const ws = makeWorkspace({ logger });
  await ws.processMessage({ event: channelMention(), client, say: async () => ({ ts: "9.9" }), forceReply: false });
  await settle();
  assert.deepEqual(statuses(client), ["processing"]);
  assert.match(logger.warnings.find((w) => w.includes("native status")), /error=missing_scope needed=chat:write/);
});

test("failure fallback: a hung or rate-limited call never delays the reply", async () => {
  let release;
  const client = fakeClient({ apiCall: () => new Promise((resolve) => { release = resolve; }) });
  let replied = false;
  const ws = makeWorkspace({ turn: async () => { replied = true; return { text: "ok" }; } });
  await ws.processMessage({ event: channelMention(), client, say: async () => ({ ts: "9.9" }), forceReply: false });
  assert.equal(replied, true);
  assert.deepEqual(statuses(client), ["processing"]);
  release({ ok: true });
  await settle();
  assert.deepEqual(statuses(client), ["processing", "active"]);
});

test("synced thread: no status when the session bridge owns the thread", async () => {
  const client = fakeClient();
  const lookups = [];
  const sessionBridge = {
    routeInbound: async () => ({ handled: false }),
    hasBinding: (conversation) => { lookups.push(conversation); return true; },
  };
  const ws = makeWorkspace({ sessionBridge });
  await ws.processMessage({ event: channelMention({ ts: "1763300000.000200", thread_ts: "1763300000.000100" }), client, say: async () => ({ ts: "9.9" }), forceReply: false });
  await settle();
  assert.deepEqual(client.calls, []);
  assert.deepEqual(lookups, [{ workspaceId: "T_ACME", channelId: "C_GENERAL", threadTs: "1763300000.000100" }]);
});

test("synced thread: a failing bridge lookup skips the status", async () => {
  const client = fakeClient();
  const sessionBridge = {
    routeInbound: async () => ({ handled: false }),
    hasBinding: async () => { throw new Error("db locked"); },
  };
  const ws = makeWorkspace({ sessionBridge });
  await ws.processMessage({ event: channelMention(), client, say: async () => ({ ts: "9.9" }), forceReply: false });
  await settle();
  assert.deepEqual(client.calls, []);
});

test("synced thread: an unbound thread still gets the status", async () => {
  const client = fakeClient();
  const sessionBridge = { routeInbound: async () => ({ handled: false }), hasBinding: () => false };
  const ws = makeWorkspace({ sessionBridge });
  await ws.processMessage({ event: channelMention(), client, say: async () => ({ ts: "9.9" }), forceReply: false });
  await settle();
  assert.deepEqual(statuses(client), ["processing", "active"]);
});

test("DM: a top-level message gets no status, even with an @mention", async () => {
  for (const text of ["hello", `<@${BOT}> hello`]) {
    const client = fakeClient();
    const ws = makeWorkspace();
    await ws.processMessage({ event: { type: "message", channel: "D_ALICE", channel_type: "im", user: ALICE, ts: "1763300000.000400", text }, client, say: async () => ({ ts: "9.9" }), forceReply: false });
    await settle();
    assert.deepEqual(client.calls, [], text);
    assert.ok(client.posts.length >= 1);
  }
});

test("DM: a message already in a thread gets the status on that thread", async () => {
  const client = fakeClient();
  const ws = makeWorkspace();
  await ws.processMessage({ event: { type: "message", channel: "D_ALICE", channel_type: "im", user: ALICE, ts: "1763300000.000500", thread_ts: "1763300000.000400", text: "and another thing" }, client, say: async () => ({ ts: "9.9" }), forceReply: false });
  await settle();
  assert.deepEqual(statuses(client), ["processing", "active"]);
  assert.deepEqual(client.calls.map((c) => [c.channel_id, c.thread_ts]), [["D_ALICE", "1763300000.000400"], ["D_ALICE", "1763300000.000400"]]);
});

test("SlackNativeStatus: clear is idempotent and skipped without a thread or apiCall", async () => {
  const client = fakeClient();
  const status = new SlackNativeStatus({ deployment: makeDeployment(true), workspace: "acme", logger: recordingLogger() });
  assert.equal(status.start({ client, channelId: "C_GENERAL", threadTs: undefined }), null);
  assert.equal(status.start({ client: {}, channelId: "C_GENERAL", threadTs: "1.1" }), null);
  const handle = status.start({ client, channelId: "C_GENERAL", threadTs: "1.1" });
  await Promise.all([handle.clear(), handle.clear()]);
  await handle.clear();
  assert.deepEqual(statuses(client), ["processing", "active"]);
});
