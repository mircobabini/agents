import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { tool } from "ai";
import { z } from "zod";

import { AndroidChannelClient } from "../src/platforms/android/client.js";
import { normalizeAndroidConfig } from "../src/platforms/android/config.js";
import { AndroidStore } from "../src/platforms/android/store.js";
import { createAndroidBridgeIo, classifyBridgeMessage } from "../src/platforms/android/session-bridge-io.js";
import { normalizeLiveSessionsConfig, resolveAndroidBridgeIdentity } from "../src/session-bridge/config.mjs";
import { createLiveSessionRuntime } from "../src/session-bridge/runtime.mjs";
import { buildSessionTools, sessionToolsEligible } from "../src/session-bridge/tools.mjs";
import { classifySessionIngress } from "../src/session-bridge/ingress-policy.mjs";
import { BridgeBindingStore } from "../src/session-bridge/binding-store.mjs";
import { BindingLifecycleCoordinator, BindingLifecycleNoticeStore } from "../src/session-bridge/lifecycle-notices.mjs";
import { buildSessionReply, buildSessionStatus } from "../src/session-bridge/presentation.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const SECRET = "test-secret-0123456789abcdef";
const silent = { log() {}, warn() {}, error() {} };

function panesFixture() {
  return [
    { pane_id: "w1:p1", terminal_id: "term_a", agent: "claude", agent_status: "idle", cwd: "/home/botley/tools/media-cli", terminal_title_stripped: "videogen hailuo fixes", agent_session: { agent: "claude", kind: "id", value: "sess-a" } },
  ];
}

function deploymentFor(root, { androidEnabled = true, slack = !androidEnabled } = {}) {
  return {
    identity: { assistant_name: "Botley" },
    history: { enabled: true, db_path: path.join(root, "messages.db") },
    people: { owner: { admin: true, emails: ["owner@example.com"], slack_ids: { example: "UADMIN1" } } },
    profiles: { defaults: { admin: { label: "admin" }, chat: { label: "chat" } } },
    platforms: { android: { enabled: true, person: "owner" } },
    live_sessions: { enabled: true, stateDir: path.join(root, "state"), binary: "herdr-test", humanName: "Owner",
      android: { enabled: androidEnabled },
      ...(slack ? { workspaces: { example: { allowedUserIds: ["UADMIN1"] } } } : {}),
      servers: [{ id: "acme", session: "default", claudeTranscriptRoot: path.join(root, "transcripts"), claudeEmptyComposerAcknowledged: true, connections: [] }],
      spawn: { enabled: true, cwdRoots: ["/home/botley"], defaultCwd: "/home/botley" } },
  };
}

// A channel client on its own, with a hand-rolled (or no) session bridge.
async function bareClient(t, sessionBridge) {
  const root = await mkdtemp(path.join(os.tmpdir(), "android-bare-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deployment = deploymentFor(root);
  const turns = [];
  const settings = { ...normalizeAndroidConfig({ enabled: true, secret: SECRET, person: "owner", data_dir: path.join(root, "android") }, { historyDbPath: deployment.history.db_path }), port: 0 };
  const client = new AndroidChannelClient({ deployment, settings, logger: silent, sessionBridge,
    turnHandler: async (args) => { turns.push(args); return { text: `echo: ${args.text}`, model: "acme/fast" }; } });
  await client.start();
  t.after(() => client.stop());
  const port = client.server.address().port;
  const api = async (method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { method,
      headers: { Authorization: `Bearer ${SECRET}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  return { client, api, turns };
}

async function setup(t, { androidEnabled = true, slack = !androidEnabled } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "android-session-bridge-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcripts = path.join(root, "transcripts", "project");
  await mkdir(transcripts, { recursive: true });
  await writeFile(path.join(transcripts, "sess-a.jsonl"), "");
  const panes = panesFixture();
  const herdr = [];
  const run = async (binary, args) => {
    herdr.push(args.slice(2));
    if (args[2] === "pane" && args[3] === "list") return { stdout: JSON.stringify({ result: { panes } }) };
    if (args[2] === "pane" && args[3] === "get") return { stdout: JSON.stringify({ result: { pane: panes[0] ?? null } }) };
    return { stdout: JSON.stringify({ result: { type: "ok" } }) };
  };
  const deployment = deploymentFor(root, { androidEnabled, slack });
  const runtime = await createLiveSessionRuntime({ run, deployment });
  t.after(() => runtime.stop());
  const turns = [];
  const settings = { ...normalizeAndroidConfig({ enabled: true, secret: SECRET, person: "owner", data_dir: path.join(root, "android") }, { historyDbPath: deployment.history.db_path }), port: 0 };
  const client = new AndroidChannelClient({ deployment, settings, logger: silent, sessionBridge: runtime,
    turnHandler: async (args) => { turns.push(args); return { text: `echo: ${args.text}`, model: "acme/fast" }; } });
  await client.start();
  t.after(() => client.stop());
  await runtime.registerAndroidClient(client);
  const port = client.server.address().port;
  const api = async (method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { method,
      headers: { Authorization: `Bearer ${SECRET}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const events = [];
  const emit = client.emit.bind(client);
  client.emit = (name, threadId, data) => { events.push({ name, threadId, data }); return emit(name, threadId, data); };
  return { runtime, client, api, turns, panes, herdr, events, deployment, run };
}

const newThread = async (api) => (await api("POST", "/threads", { title: "t" })).body.thread;
const handleOf = async (runtime, threadId) => (await runtime.listSessions({ platform: "android", userId: "owner", threadTs: threadId }))[0].handle;

test("android thread meta: PRAGMA-guarded migration on an old threads table, merged patches", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "android-meta-"));
  try {
    const dbPath = path.join(dir, "android.db");
    const old = new Database(dbPath);
    old.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, unread INTEGER NOT NULL DEFAULT 0, next_seq INTEGER NOT NULL DEFAULT 1)");
    old.prepare("INSERT INTO threads (id, created_at, updated_at) VALUES ('t_oldthread001', 'x', 'x')").run();
    old.close();
    const store = new AndroidStore({ dbPath, filesDir: path.join(dir, "files") });
    assert.equal(store.threadMeta("t_oldthread001"), null);
    store.updateThreadMeta("t_oldthread001", { session: { terminal_id: "term_a" } });
    store.updateThreadMeta("t_oldthread001", { last_session: { reason: "detached" } });
    assert.deepEqual(store.threadMeta("t_oldthread001"), { session: { terminal_id: "term_a" }, last_session: { reason: "detached" } });
    store.close();
    // Re-opening an already-migrated database is a no-op.
    new AndroidStore({ dbPath, filesDir: path.join(dir, "files") }).close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("thread JSON carries meta on GET, POST and PATCH; capabilities report sessions", async (t) => {
  const { api } = await setup(t);
  const thread = await newThread(api);
  assert.equal(thread.meta, null);
  const patched = (await api("PATCH", `/threads/${thread.id}`, { title: "renamed" })).body.thread;
  assert.equal(patched.meta, null);
  assert.ok((await api("GET", "/threads")).body.threads.every((row) => "meta" in row));
  assert.deepEqual((await api("GET", "/capabilities")).body.sessions, { enabled: true, spawn: true });
});

test("connect binds the current android thread, sets meta.session, and bound messages skip the model", async (t) => {
  const { runtime, api, turns, events, client } = await setup(t);
  const thread = await newThread(api);
  const handle = await handleOf(runtime, thread.id);
  const connected = await runtime.connectSession({ platform: "android", workspace: "android", userId: "owner", channelId: "android", threadTs: thread.id, handle });
  assert.equal(connected.disposition, "loaded");
  assert.deepEqual(connected.binding.slack, { workspaceId: "android", channelId: "android", threadTs: thread.id });
  const session = client.threadMeta(thread.id).session;
  assert.deepEqual(Object.keys(session).sort(), ["bound_at", "cwd", "harness", "host", "native_session_id", "pane_id", "server_id", "terminal_id", "title"]);
  assert.equal(session.host, "acme");
  assert.equal(session.terminal_id, "term_a");
  assert.equal(session.pane_id, "w1:p1");
  assert.equal(session.native_session_id, "sess-a");
  assert.equal(session.harness, "claude");
  assert.equal(session.cwd, "/home/botley/tools/media-cli");
  assert.ok(events.some((e) => e.name === "thread.updated" && e.data.thread.meta?.session?.terminal_id === "term_a"));

  const sent = await api("POST", `/threads/${thread.id}/messages`, { text: "hello terminal" });
  assert.equal(sent.body.handled, "session");
  assert.ok(["delivered", "scheduled"].includes(sent.body.session.disposition), sent.body.session.disposition);
  assert.equal(turns.length, 0);
  const rows = (await api("GET", `/threads/${thread.id}/messages`)).body.messages;
  assert.equal(rows.find((m) => m.role === "user").text, "hello terminal");
  const forwarded = rows.find((m) => /Forwarded to claude/.test(m.text));
  assert.equal(forwarded.role, "status");
  assert.equal(forwarded.kind, "progress");
  assert.equal(forwarded.meta.binding.terminal_id, "term_a");
});

test("control words route through the bridge; detach clears meta.session into last_session", async (t) => {
  const { runtime, api, turns, client } = await setup(t);
  const thread = await newThread(api);
  const listed = await api("POST", `/threads/${thread.id}/messages`, { text: "session list" });
  assert.equal(listed.body.session.disposition, "listed");
  const loaded = await api("POST", `/threads/${thread.id}/messages`, { text: "session load 1" });
  assert.equal(loaded.body.session.disposition, "loaded");
  const bound = client.threadMeta(thread.id).session;
  assert.equal(bound.terminal_id, "term_a");
  const detached = await api("POST", `/threads/${thread.id}/messages`, { text: "session detach" });
  assert.equal(detached.body.session.disposition, "detached");
  const meta = client.threadMeta(thread.id);
  assert.equal(meta.session, null);
  assert.equal(meta.last_session.reason, "detached");
  assert.equal(meta.last_session.terminal_id, "term_a");
  assert.ok(meta.last_session.ended_at);
  assert.equal(turns.length, 0);
  // A detached thread returns to normal chat.
  const chat = await api("POST", `/threads/${thread.id}/messages`, { text: "back to you", wait: true });
  assert.equal(chat.body.reply, "echo: back to you");
  assert.equal(turns.length, 1);
  void runtime;
});

test("unbound threads still run a model turn, and the turn context gets android session tools", async (t) => {
  const { api, turns, runtime } = await setup(t);
  const thread = await newThread(api);
  const reply = await api("POST", `/threads/${thread.id}/messages`, { text: "just chatting", wait: true });
  assert.equal(reply.body.reply, "echo: just chatting");
  assert.equal(turns.length, 1);
  const context = turns[0].context;
  assert.ok(sessionToolsEligible(context, runtime));
  const tools = buildSessionTools({ tool, z, context, sessionBridge: runtime });
  assert.ok("connect_terminal_session" in tools && "spawn_terminal_session" in tools);
});

test("attachments on a bound thread are copied into the session file store and forwarded", async (t) => {
  const { runtime, api, turns, herdr, client } = await setup(t);
  const thread = await newThread(api);
  await runtime.connectSession({ platform: "android", userId: "owner", threadTs: thread.id, handle: await handleOf(runtime, thread.id) });
  const res = await fetch(`http://127.0.0.1:${client.server.address().port}/threads/${thread.id}/attachments`, { method: "POST",
    headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "text/plain", "X-Filename": "notes.txt" }, body: "hello file" });
  const { attachment } = await res.json();
  const sent = await api("POST", `/threads/${thread.id}/messages`, { text: "see attached", attachment_ids: [attachment.id] });
  assert.ok(["delivered", "scheduled"].includes(sent.body.session.disposition), sent.body.session.disposition);
  assert.equal(turns.length, 0);
  const pasted = herdr.find((args) => args[0] === "pane" && args[1] === "send-text");
  assert.match(pasted.at(-1), /see attached\nAttachment file path: \//);
  const rows = (await api("GET", `/threads/${thread.id}/messages`)).body.messages;
  assert.ok(rows.some((m) => /with 1 attachment/.test(m.text)));
});

test("the output pump posts the session status card into the bound android thread", async (t) => {
  const { runtime, api } = await setup(t);
  const thread = await newThread(api);
  await runtime.connectSession({ platform: "android", userId: "owner", threadTs: thread.id, handle: await handleOf(runtime, thread.id) });
  runtime.start();
  let card = null;
  for (let attempt = 0; attempt < 40 && !card; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const rows = (await api("GET", `/threads/${thread.id}/messages`)).body.messages;
    card = rows.find((m) => m.role === "status" && m.kind === "progress" && /^(Ready|Done|Working|State unknown)/.test(m.text));
  }
  assert.ok(card, "status card posted");
  assert.equal(card.meta.terminal, true);
  assert.equal(card.meta.binding.native_session_id, "sess-a");
});

test("bound thread fails closed when the native session is gone: error status, no turn", async (t) => {
  const { runtime, api, turns, panes } = await setup(t);
  const thread = await newThread(api);
  await runtime.connectSession({ platform: "android", userId: "owner", threadTs: thread.id, handle: await handleOf(runtime, thread.id) });
  panes.length = 0;
  const sent = await api("POST", `/threads/${thread.id}/messages`, { text: "are you there" });
  assert.equal(sent.body.handled, "session");
  assert.equal(turns.length, 0);
  const rows = (await api("GET", `/threads/${thread.id}/messages`)).body.messages;
  const last = rows.at(-1);
  assert.equal(last.role, "status");
  assert.equal(last.kind, "error");
});

test("android tools are fail-closed: disabled lane, wrong person, non-thread, spawn roots", async (t) => {
  const { runtime, api } = await setup(t);
  const thread = await newThread(api);
  const context = { platform: "android", isDM: true, permissionLevel: "admin", userId: "owner", threadId: thread.id, workspace: "android", channelId: "android" };
  assert.ok(sessionToolsEligible(context, runtime));
  assert.ok(!sessionToolsEligible(context, { toolsAvailable: true, androidToolsAvailable: false }));
  assert.ok(!sessionToolsEligible({ ...context, permissionLevel: "owner" }, runtime));
  assert.ok(!sessionToolsEligible({ ...context, threadId: undefined }, runtime));
  await assert.rejects(runtime.listSessions({ platform: "android", userId: "someone", threadTs: thread.id }), /canonical admins/);
  await assert.rejects(runtime.connectSession({ platform: "android", userId: "owner", threadTs: "t_doesnotexist", handle: "abc" }), /Android app thread/);
  await assert.rejects(runtime.spawnSession({ platform: "android", userId: "owner", threadTs: thread.id, kind: "pi", cwd: "/etc" }), /outside the allowed roots/);
});

test("android lane disabled: no android tools, bound check is false, messages run turns", async (t) => {
  const { runtime, api, turns } = await setup(t, { androidEnabled: false });
  assert.equal(runtime.androidToolsAvailable, false);
  const thread = await newThread(api);
  assert.ok(!sessionToolsEligible({ platform: "android", isDM: true, permissionLevel: "admin", userId: "owner", threadId: thread.id }, runtime));
  const reply = await api("POST", `/threads/${thread.id}/messages`, { text: "session list", wait: true });
  assert.equal(reply.body.reply, "echo: session list");
  assert.equal(turns.length, 1);
  assert.deepEqual((await api("GET", "/capabilities")).body.sessions, { enabled: false, spawn: false });
});

test("deleting a bound thread detaches its session", async (t) => {
  const { runtime, api } = await setup(t);
  const thread = await newThread(api);
  await runtime.connectSession({ platform: "android", userId: "owner", threadTs: thread.id, handle: await handleOf(runtime, thread.id) });
  assert.equal(runtime.androidThreadWantsBridge({ threadId: thread.id, text: "hi" }), true);
  await api("DELETE", `/threads/${thread.id}`);
  const other = await newThread(api);
  // The native session is free again: a new thread can bind it without displacement notices.
  const connected = await runtime.connectSession({ platform: "android", userId: "owner", threadTs: other.id, handle: await handleOf(runtime, other.id) });
  assert.equal(connected.displaced.length, 0);
});

test("android IO sink: status rows update in place, replies carry terminal binding meta", async () => {
  const rows = new Map();
  let next = 0;
  const client = {
    store: { getMessage: (id) => rows.get(id) ?? null },
    postMessage: ({ threadId, role, kind, text, meta }) => { const row = { id: `m_test${String(++next).padStart(6, "0")}`, thread_id: threadId, role, kind, text, meta }; rows.set(row.id, row); return row; },
    updateMessage: (id, { text }) => { const row = rows.get(id); if (!row) return null; row.text = text; return row; },
  };
  const binding = { server_id: "acme", terminal_id: "term_a", native_session_id: "sess-a", harness: "claude" };
  const io = createAndroidBridgeIo(client, { threadId: "t_thread000001", bindingMeta: () => binding });
  const status = await io.postMessage(buildSessionStatus({ state: "working", harness: "claude", model: "opus" }));
  assert.equal(rows.get(status.ts).role, "status");
  assert.equal(rows.get(status.ts).kind, "progress");
  assert.match(rows.get(status.ts).text, /^Working\nclaude · opus$/);
  await io.updateMessage({ ts: status.ts, ...buildSessionStatus({ state: "idle", harness: "claude" }) });
  assert.match(rows.get(status.ts).text, /^Ready/);
  const [reply] = buildSessionReply("a < b & c", { harness: "claude" });
  const posted = await io.postMessage(reply);
  assert.equal(rows.get(posted.ts).role, "assistant");
  assert.equal(rows.get(posted.ts).kind, "reply");
  assert.equal(rows.get(posted.ts).text, "a < b & c");
  assert.deepEqual(rows.get(posted.ts).meta, { terminal: true, binding, footer: "claude" });
  await assert.rejects(io.updateMessage({ ts: posted.ts, text: "x" }), /only messages posted/);
  const error = await io.postMessage({ text: "nope", bridgeTone: "error" });
  assert.equal(rows.get(error.ts).kind, "error");
  const fresh = createAndroidBridgeIo(client, { threadId: "t_thread000001" });
  await fresh.adoptMessage({ ts: status.ts });
  await fresh.updateMessage({ ts: status.ts, ...buildSessionStatus({ state: "blocked" }) });
  assert.match(rows.get(status.ts).text, /Waiting for terminal input/);
  await assert.rejects(createAndroidBridgeIo(client, { threadId: "t_otherthread1" }).adoptMessage({ ts: status.ts }), /owned status/);
  assert.equal(classifyBridgeMessage({ text: "x", bridgeTone: "notice" }), "notice");
});

test("config: android lane needs an admin platforms.android.person and a valid shape", async (t) => {
  const base = { enabled: true, stateDir: "/tmp/x", servers: [{ id: "acme", session: "default" }] };
  assert.deepEqual(normalizeLiveSessionsConfig({ ...base, android: { enabled: true } }).workspaces, {});
  assert.equal(normalizeLiveSessionsConfig({ ...base, workspace: "w", allowedUserIds: ["UADMIN1"] }).android.enabled, false);
  assert.throws(() => normalizeLiveSessionsConfig({ ...base }), /live_sessions\.workspace/);
  assert.throws(() => normalizeLiveSessionsConfig({ ...base, android: { enabled: "yes" } }), /boolean enabled/);
  assert.throws(() => normalizeLiveSessionsConfig({ ...base, android: { enabled: true }, workspaces: { android: { allowedUserIds: ["UADMIN1"] } } }), /reserved android/);
  assert.equal(resolveAndroidBridgeIdentity({ platforms: { android: { person: "alex" } }, people: { alex: { admin: true } } }).userId, "android:alex");
  assert.throws(() => resolveAndroidBridgeIdentity({ platforms: { android: { person: "alex" } }, people: { alex: { admin: false } } }), /admin/);
  assert.throws(() => resolveAndroidBridgeIdentity({ platforms: { android: {} }, people: {} }), /admin/);
  const root = await mkdtemp(path.join(os.tmpdir(), "android-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(createLiveSessionRuntime({ deployment: { live_sessions: { ...base, stateDir: path.join(root, "state"), android: { enabled: true } },
    platforms: { android: { person: "kid" } }, people: { kid: { admin: false } } } }), /admin/);
});

test("ingress and stores accept android threads only as a complete android tuple", () => {
  const event = { workspaceId: "android", channelId: "android", ts: "m_message00001", threadTs: "t_thread000001", userId: "android:owner", text: "session list", isDm: true, attachments: [] };
  const decision = classifySessionIngress({ enabled: true, trustedSlackUserIds: ["android:owner"], canonicalAdmin: true, event });
  assert.equal(decision.disposition, "session");
  assert.equal(decision.conversation.platform, "android");
  assert.equal(classifySessionIngress({ enabled: true, trustedSlackUserIds: ["UADMIN1"], canonicalAdmin: true, event }).disposition, "reject");
  assert.equal(classifySessionIngress({ enabled: true, trustedSlackUserIds: ["android:owner"], canonicalAdmin: true, event: { ...event, channelId: "DADMIN1" } }).disposition, "reject");
  const db = new Database(":memory:");
  try {
    const store = new BridgeBindingStore(db);
    const lifecycle = new BindingLifecycleCoordinator(store, new BindingLifecycleNoticeStore(db));
    const native = { serverId: "acme", terminalId: "term_a", nativeSessionId: "sess-a" };
    assert.throws(() => store.attach({ native, slack: { workspaceId: "TEXAMPLE", channelId: "android", threadTs: "t_thread000001" }, actorUserId: "android:owner" }), /android threads/);
    assert.throws(() => store.attach({ native, slack: { workspaceId: "android", channelId: "android", threadTs: "1788000000.000100" }, actorUserId: "android:owner" }), /android threads/);
    lifecycle.attach({ native, slack: { workspaceId: "android", channelId: "android", threadTs: "t_thread000001" }, actorUserId: "android:owner" });
    const moved = lifecycle.attach({ native, slack: { workspaceId: "android", channelId: "android", threadTs: "t_thread000002" }, actorUserId: "android:owner" });
    assert.equal(moved.lifecycleNotices.length, 1);
    assert.match(moved.lifecycleNotices[0].message.text, /Android app/);
    assert.equal(store.listByWorkspace({ workspaceId: "android" }).length, 2);
  } finally {
    db.close();
  }
});

test("bridge errors on a bound thread post an error row and never start a turn", async (t) => {
  const bridge = { androidSessions: { enabled: true }, androidThreadWantsBridge: () => true,
    routeAndroidInbound: async () => { throw new Error("boom"); } };
  const { api, turns } = await bareClient(t, bridge);
  const thread = await newThread(api);
  const sent = await api("POST", `/threads/${thread.id}/messages`, { text: "hello terminal", wait: true });
  assert.equal(sent.body.session.disposition, "error");
  assert.equal(turns.length, 0);
  const last = (await api("GET", `/threads/${thread.id}/messages`)).body.messages.at(-1);
  assert.equal(last.role, "status");
  assert.equal(last.kind, "error");
});

test("a bound thread with no registered android channel fails closed, and start releases it", async (t) => {
  const { runtime, api, client, turns, deployment, run } = await setup(t);
  const thread = await newThread(api);
  await runtime.connectSession({ platform: "android", userId: "owner", threadTs: thread.id, handle: await handleOf(runtime, thread.id) });
  // A second boot on the same state whose android channel never registered.
  const unregistered = await createLiveSessionRuntime({ run, deployment });
  t.after(() => unregistered.stop());
  assert.equal(unregistered.androidThreadWantsBridge({ threadId: thread.id, text: "hi" }), true);
  await assert.rejects(unregistered.routeAndroidInbound({ threadId: thread.id, messageId: "m_message00001", text: "hi" }), /not registered/);
  client.sessionBridge = unregistered;
  const sent = await api("POST", `/threads/${thread.id}/messages`, { text: "are you there" });
  assert.equal(sent.body.session.disposition, "error");
  assert.equal(turns.length, 0);
  unregistered.start();
  assert.equal(unregistered.androidThreadWantsBridge({ threadId: thread.id, text: "hi" }), false);
});

test("turning the android lane off releases bindings at boot and moves meta to last_session", async (t) => {
  const { runtime, api, client, turns, deployment, run } = await setup(t);
  const thread = await newThread(api);
  await runtime.connectSession({ platform: "android", userId: "owner", threadTs: thread.id, handle: await handleOf(runtime, thread.id) });
  assert.ok(client.threadMeta(thread.id).session);
  const off = { ...deployment, live_sessions: { ...deployment.live_sessions, android: { enabled: false }, workspaces: { example: { allowedUserIds: ["UADMIN1"] } } } };
  const disabled = await createLiveSessionRuntime({ run, deployment: off });
  t.after(() => disabled.stop());
  client.sessionBridge = disabled;
  await disabled.registerAndroidClient(client);
  const meta = client.threadMeta(thread.id);
  assert.equal(meta.session, null);
  assert.equal(meta.last_session.reason, "android_disabled");
  const reply = await api("POST", `/threads/${thread.id}/messages`, { text: "normal again", wait: true });
  assert.equal(reply.body.reply, "echo: normal again");
  assert.equal(turns.length, 1);
});

test("meta.session with no live-session bridge is refused until session detach clears it", async (t) => {
  const { client, api, turns } = await bareClient(t, null);
  const thread = await newThread(api);
  client.updateThreadMeta(thread.id, { session: { host: "acme", terminal_id: "term_a" } });
  const refused = await api("POST", `/threads/${thread.id}/messages`, { text: "hello terminal" });
  assert.equal(refused.body.session.disposition, "bridge_unavailable");
  assert.equal((await api("GET", `/threads/${thread.id}/messages`)).body.messages.at(-1).kind, "error");
  await api("POST", `/threads/${thread.id}/messages`, { text: "session detach" });
  const meta = client.threadMeta(thread.id);
  assert.equal(meta.session, null);
  assert.equal(meta.last_session.reason, "bridge_unavailable");
  assert.equal(turns.length, 0);
  const reply = await api("POST", `/threads/${thread.id}/messages`, { text: "chat", wait: true });
  assert.equal(reply.body.reply, "echo: chat");
});

test("deleting a thread whose session cannot be detached returns 409 and keeps it", async (t) => {
  const bridge = { androidSessions: { enabled: true }, androidThreadWantsBridge: () => false,
    androidThreadDeleted: async () => { throw new Error("BINDING_MISMATCH"); } };
  const { api } = await bareClient(t, bridge);
  const thread = await newThread(api);
  const deleted = await api("DELETE", `/threads/${thread.id}`);
  assert.equal(deleted.status, 409);
  assert.ok((await api("GET", "/threads")).body.threads.some((row) => row.id === thread.id));
});

test("Slack sessions are unchanged with the android lane present", async (t) => {
  const { runtime, api, client } = await setup(t, { androidEnabled: true, slack: true });
  const posts = [];
  const slackClient = { chat: { postMessage: async (m) => { posts.push(m); return { ts: `1788000001.${String(posts.length).padStart(6, "0")}` }; } }, files: { info: async () => {}, uploadV2: async () => {} } };
  await runtime.registerSlackWorkspace({ workspace: "example", workspaceId: "TEXAMPLE", client: slackClient, botToken: "synthetic-token", botUserId: "UBOT" });
  assert.equal(runtime.toolsAvailable, true);
  const dmContext = { platform: "slack", workspace: "example", isDM: true, permissionLevel: "admin", userId: "UADMIN1", channelId: "DADMIN1", bridgeThreadTs: "1788000000.000100" };
  assert.ok(sessionToolsEligible(dmContext, runtime));
  const target = { workspace: "example", userId: "UADMIN1", channelId: "DADMIN1", threadTs: "1788000000.000100" };
  const [listed] = await runtime.listSessions(target);
  const connected = await runtime.connectSession({ ...target, handle: listed.handle });
  assert.equal(connected.disposition, "loaded");
  assert.deepEqual(connected.binding.slack, { workspaceId: "TEXAMPLE", channelId: "DADMIN1", threadTs: "1788000000.000100" });
  assert.ok(posts.some((m) => /Synced thread connected/.test(m.text)));
  const sent = await runtime.sendToSession({ ...target, text: "hello from slack" });
  assert.ok(["delivered", "scheduled"].includes(sent.disposition), sent.disposition);
  await assert.rejects(runtime.connectSession({ ...target, channelId: "CPUBLIC1", handle: listed.handle }), /direct messages/);
  // Loading the same session from an app thread displaces the Slack binding.
  const thread = await newThread(api);
  const moved = await runtime.connectSession({ platform: "android", userId: "owner", threadTs: thread.id, handle: listed.handle });
  assert.equal(moved.displaced[0].slack.workspaceId, "TEXAMPLE");
  assert.equal(client.threadMeta(thread.id).session.terminal_id, "term_a");
  assert.equal(runtime.start(), undefined);
});

test("android-only runtime offers no Slack tools; android host must be loopback; binding rows page by revision", async (t) => {
  const { runtime } = await setup(t);
  assert.equal(runtime.toolsAvailable, false);
  assert.ok(!sessionToolsEligible({ platform: "slack", workspace: "example", isDM: true, permissionLevel: "admin", userId: "UADMIN1", channelId: "DADMIN1" }, runtime));
  assert.throws(() => resolveAndroidBridgeIdentity({ platforms: { android: { person: "j", host: "0.0.0.0" } }, people: { j: { admin: true } } }), /loopback/);
  assert.equal(resolveAndroidBridgeIdentity({ platforms: { android: { person: "j", host: "::1" } }, people: { j: { admin: true } } }).personId, "j");
  const db = new Database(":memory:");
  try {
    const store = new BridgeBindingStore(db);
    for (let i = 0; i < 5; i += 1) store.attach({ native: { serverId: "acme", terminalId: `term_${i}`, nativeSessionId: `sess-${i}` }, slack: { workspaceId: "android", channelId: "android", threadTs: `t_thread00000${i}` }, actorUserId: "android:owner" });
    const first = store.listByWorkspace({ workspaceId: "android", limit: 2 });
    const second = store.listByWorkspace({ workspaceId: "android", limit: 2, afterRevision: first.at(-1).revision });
    const third = store.listByWorkspace({ workspaceId: "android", limit: 2, afterRevision: second.at(-1).revision });
    assert.deepEqual([...first, ...second, ...third].map((b) => b.slack.threadTs), ["t_thread000000", "t_thread000001", "t_thread000002", "t_thread000003", "t_thread000004"]);
  } finally {
    db.close();
  }
});
