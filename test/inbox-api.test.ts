// The inbox API for external clients: scoped API keys on /api/inbox, its stream, and marks,
// plus the session fields a non-web client needs to open a live pane.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as InboxModule from "../lib/inbox";

const dataDir = mkdtempSync(join(tmpdir(), "inbox-api-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-inbox-api-0123456789abcdef";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { listInboxStates }: typeof InboxModule = await import("../lib/inbox" + ".ts");
const listRoute = await import("../app/api/inbox/route" + ".ts");
const streamRoute = await import("../app/api/inbox/stream/route" + ".ts");
const marksRoute = await import("../app/api/inbox/marks/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(1, "owner@example.com", "Owner", "member", "team");
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(2, "other@example.com", "Other", "member", "team");
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, created_by) VALUES ('ws-1', 'Acme App', 'linked', '/srv/acme', 'ready', 1)").run();

createThread({ id: "t-chat", userId: 1, title: "Plain chat" });
createThread({ id: "t-live", userId: 1, title: "Live session" });
createThread({ id: "t-ended", userId: 1, title: "Ended session" });
createThread({ id: "t-other", userId: 2, title: "Not mine" });
db.prepare("UPDATE threads SET workspace_id = 'ws-1' WHERE id IN ('t-live', 't-ended')").run();
const addSession = db.prepare(
  `INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, native_session_id, herdr_server, terminal_id, closed_at)
   VALUES (?, ?, 'claude', '/srv/acme', 'ws-1', ?, ?, ?, ?)`,
);
addSession.run("t-live", "w1:p3", "native-abc", "botley", "term-1", null);
addSession.run("t-ended", "w1:p4", "native-old", null, "term-2", "2026-01-01 10:00:00");

const readKey = generateApiKey(1, "phone", ["inbox:read"]).rawKey;
const rwKey = generateApiKey(1, "phone", ["inbox:read", "inbox:write"]).rawKey;
const unscopedKey = generateApiKey(1, "cli").rawKey;
const workerKey = generateApiKey(1, "worker", ["jobs:worker"]).rawKey;
const otherRwKey = generateApiKey(2, "phone", ["inbox:read", "inbox:write"]).rawKey;

const req = (path: string, key: string, init: RequestInit = {}) =>
  new Request(`http://example.com${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${key}` } });
const mark = (key: string, threadId: string, action: string) =>
  marksRoute.POST(req("/api/inbox/marks", key, { method: "POST", body: JSON.stringify({ threadId, action }), headers: { "Content-Type": "application/json" } }));

test("GET /api/inbox: inbox:read and unscoped keys list the owner's threads; other scoped keys are refused", async () => {
  for (const key of [readKey, rwKey, unscopedKey]) {
    const res = await listRoute.GET(req("/api/inbox", key));
    assert.equal(res.status, 200);
    const ids = ((await res.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id).sort();
    assert.deepEqual(ids, ["t-chat", "t-ended", "t-live"]);
  }
  assert.equal((await listRoute.GET(req("/api/inbox", workerKey))).status, 401);
});

test("inbox rows carry workspace and live-session details", async () => {
  const items = ((await (await listRoute.GET(req("/api/inbox", readKey))).json()) as { items: InboxModule.InboxState[] }).items;
  const byId = new Map(items.map((i) => [i.id, i]));
  const live = byId.get("t-live")!;
  assert.equal(live.title, "Live session");
  assert.equal(live.workspaceId, "ws-1");
  assert.equal(live.workspaceName, "Acme App");
  assert.ok(live.updatedAt);
  // No watcher poll has run, so the pane's status isn't known yet.
  assert.deepEqual(live.session, { status: "unknown", nativeSessionId: "native-abc", herdrServer: "botley", paneId: "w1:p3", terminalId: "term-1" });
  assert.equal(live.sessionOpen, true);
  const ended = byId.get("t-ended")!;
  assert.deepEqual(ended.session, { status: "ended", nativeSessionId: "native-old", herdrServer: "default", paneId: null, terminalId: "term-2" });
  const chat = byId.get("t-chat")!;
  assert.equal(chat.session, null);
  assert.equal(chat.workspaceId, null);
  assert.equal(chat.workspaceName, null);
});

test("a session still reserving its pane reports starting", () => {
  createThread({ id: "t-start", userId: 1, title: "Starting" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd) VALUES ('t-start', '', 'shell', '/srv/acme')").run();
  const row = listInboxStates(1, ["t-start"])[0];
  assert.equal(row.session?.status, "starting");
  assert.equal(row.session?.paneId, null);
});

test("GET /api/inbox/stream: inbox:read keys get the snapshot; other scoped keys are refused", async () => {
  assert.equal((await streamRoute.GET(req("/api/inbox/stream", workerKey))).status, 401);
  const controller = new AbortController();
  const res = await streamRoute.GET(new Request("http://example.com/api/inbox/stream", { headers: { Authorization: `Bearer ${readKey}` }, signal: controller.signal }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") ?? "", /text\/event-stream/);
  const reader = res.body!.getReader();
  let text = "";
  while (!text.includes("event: snapshot")) text += new TextDecoder().decode((await reader.read()).value);
  while (!text.endsWith("\n\n")) text += new TextDecoder().decode((await reader.read()).value);
  const data = JSON.parse(text.split("event: snapshot\ndata: ")[1].split("\n")[0]) as { items: Array<{ id: string }> };
  assert.ok(data.items.some((i) => i.id === "t-live"));
  controller.abort();
  await reader.cancel();
});

test("POST /api/inbox/marks: needs inbox:write (or an unscoped key) and the caller's own thread", async () => {
  assert.equal((await mark(readKey, "t-chat", "archive")).status, 401, "read-only key");
  assert.equal((await mark(workerKey, "t-chat", "archive")).status, 401, "unrelated scope");
  assert.equal((await mark(otherRwKey, "t-chat", "archive")).status, 403, "someone else's thread");
  assert.equal((await mark(rwKey, "t-missing", "archive")).status, 404);
  assert.equal((await mark(rwKey, "t-chat", "bogus")).status, 400);

  assert.equal((await mark(rwKey, "t-chat", "archive")).status, 200);
  assert.equal(listInboxStates(1, ["t-chat"])[0].archived, true);
  assert.equal((await mark(unscopedKey, "t-chat", "unarchive")).status, 200);
  assert.equal(listInboxStates(1, ["t-chat"])[0].archived, false);
  assert.equal((await mark(rwKey, "t-chat", "unread")).status, 200);
  assert.equal(listInboxStates(1, ["t-chat"])[0].unread, true);
});

test("session status falls back to the watcher's saved status when it has no live reading", () => {
  const status = () => listInboxStates(1, ["t-live"])[0].session;
  db.prepare("UPDATE agent_sessions SET last_status = 'working' WHERE thread_id = 't-live'").run();
  assert.equal(status()?.status, "working");
  db.prepare("UPDATE agent_sessions SET last_status = 'done' WHERE thread_id = 't-live'").run();
  assert.equal(status()?.status, "idle");
  // A live reading wins over the saved one.
  const live = (globalThis as typeof globalThis & { __agentsSessionLive?: Map<string, unknown> }).__agentsSessionLive ??= new Map();
  live.set("t-live", { status: "blocked", line: null, dialog: "Allow?" });
  try {
    assert.equal(status()?.status, "blocked");
  } finally {
    live.delete("t-live");
    db.prepare("UPDATE agent_sessions SET last_status = NULL WHERE thread_id = 't-live'").run();
  }
});

test("background shells keep a finished session chat working, not unread", () => {
  const live = (globalThis as typeof globalThis & { __agentsSessionLive?: Map<string, unknown> }).__agentsSessionLive ??= new Map();
  const row = () => listInboxStates(1, ["t-live"])[0];
  db.prepare("UPDATE threads SET last_reply_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), last_preview = 'All done' WHERE id = 't-live'").run();
  try {
    live.set("t-live", { status: "done", line: "✻ Cooked for 26s", dialog: null, shells: 1 });
    assert.deepEqual([row().working, row().running, row().unread, row().shells, row().preview], [true, false, false, 1, "Waiting on 1 shell"]);
    assert.equal(row().session?.status, "idle", "the harness itself is idle");
    live.set("t-live", { status: "done", line: null, dialog: null, shells: 3 });
    assert.equal(row().preview, "Waiting on 3 shells");
    live.set("t-live", { status: "working", line: "Baking · 5s", dialog: null, shells: 1 });
    assert.deepEqual([row().preview, row().running], ["Baking · 5s", true], "a live status line wins");
    live.set("t-live", { status: "working", line: null, dialog: null, shells: 1 });
    assert.equal(row().preview, "All done", "a running harness never shows the shells text");
    live.set("t-live", { status: "blocked", line: null, dialog: "Allow?", shells: 1 });
    assert.deepEqual([row().blocked, row().working, row().running, row().preview], [true, false, false, "Allow?"], "blocked wins over shells");
    live.set("t-live", { status: "done", line: null, dialog: null, shells: 0 });
    assert.deepEqual([row().working, row().unread, row().shells, row().preview], [false, true, 0, "All done"], "unread once the shells finish");
  } finally {
    live.delete("t-live");
    db.prepare("UPDATE threads SET last_reply_at = NULL, last_preview = NULL WHERE id = 't-live'").run();
  }
});

test("liveLine is only a parsed working status line, never the last reply", () => {
  const live = (globalThis as typeof globalThis & { __agentsSessionLive?: Map<string, unknown> }).__agentsSessionLive ??= new Map();
  const row = () => listInboxStates(1, ["t-live"])[0];
  db.prepare("UPDATE threads SET last_reply_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), last_preview = 'Earlier reply text' WHERE id = 't-live'").run();
  try {
    live.set("t-live", { status: "working", line: "Thinking · 42s", liveLine: "Thinking · 42s", dialog: null, shells: 0 });
    assert.deepEqual([row().liveLine, row().preview], ["Thinking · 42s", "Thinking · 42s"]);
    // No parsed status line (Codex, pi, a Claude turn just starting): preview falls back to the reply, liveLine doesn't.
    live.set("t-live", { status: "working", line: null, dialog: null, shells: 0 });
    assert.deepEqual([row().liveLine, row().preview], [null, "Earlier reply text"]);
    // Raw screen text in line (working, no live parse) isn't a status line either.
    live.set("t-live", { status: "working", line: "some raw last line", dialog: null, shells: 0 });
    assert.equal(row().liveLine, null);
    live.set("t-live", { status: "blocked", line: null, liveLine: "Thinking · 50s", dialog: "Allow?", shells: 0 });
    assert.equal(row().liveLine, null, "blocked shows the dialog, not a working line");
    live.set("t-live", { status: "done", line: null, dialog: null, shells: 0 });
    assert.equal(row().liveLine, null);
  } finally {
    live.delete("t-live");
    db.prepare("UPDATE threads SET last_reply_at = NULL, last_preview = NULL WHERE id = 't-live'").run();
  }
});

test("a stream whose request was already aborted releases its viewer at once", async () => {
  const { subscriberCount } = await import("../lib/inbox-events" + ".ts");
  const before = subscriberCount();
  const ac = new AbortController();
  ac.abort();
  const res = await streamRoute.GET(req("/api/inbox/stream", readKey, { signal: ac.signal }));
  assert.equal(subscriberCount(), before, "no viewer left counted");
  const { done } = await res.body!.getReader().read();
  assert.equal(done, true, "the stream is closed");
});

test("a stream whose snapshot read throws releases its viewer", async () => {
  const { subscriberCount } = await import("../lib/inbox-events" + ".ts");
  const before = subscriberCount();
  const origError = console.error;
  console.error = () => {};
  db.exec("ALTER TABLE agent_sessions RENAME TO agent_sessions_hidden");
  try {
    const res = await streamRoute.GET(req("/api/inbox/stream", readKey));
    assert.equal(subscriberCount(), before, "no viewer left counted");
    const { done } = await res.body!.getReader().read();
    assert.equal(done, true, "the stream is closed");
  } finally {
    db.exec("ALTER TABLE agent_sessions_hidden RENAME TO agent_sessions");
    console.error = origError;
  }
});

test("a gone status (defensive; the watcher closes vanished panes instead) reads as ended with no pane id", () => {
  const live = (globalThis as typeof globalThis & { __agentsSessionLive?: Map<string, unknown> }).__agentsSessionLive ??= new Map();
  live.set("t-live", { status: "gone", line: null, dialog: null });
  try {
    const session = listInboxStates(1, ["t-live"])[0].session;
    assert.equal(session?.status, "ended");
    assert.equal(session?.paneId, null);
    assert.equal(session?.terminalId, "term-1");
  } finally {
    live.delete("t-live");
  }
  db.prepare("UPDATE agent_sessions SET last_status = 'gone' WHERE thread_id = 't-live'").run();
  assert.deepEqual([listInboxStates(1, ["t-live"])[0].session?.status, listInboxStates(1, ["t-live"])[0].session?.paneId], ["ended", null]);
  db.prepare("UPDATE agent_sessions SET last_status = NULL WHERE thread_id = 't-live'").run();
});

test("a first native session id reaches inbox streams", async () => {
  const { noteNativeSession, getSession } = await import("../lib/sessions/service" + ".ts");
  const { subscribeInbox } = await import("../lib/inbox-events" + ".ts");
  createThread({ id: "t-native", userId: 1, title: "Native" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd) VALUES ('t-native', 'w1:p9', 'claude', '/srv/acme')").run();
  const seen: string[] = [];
  const unsubscribe = subscribeInbox((id: string) => seen.push(id));
  try {
    await noteNativeSession(getSession("t-native")!, "native-new");
  } finally {
    unsubscribe();
  }
  assert.deepEqual(seen, ["t-native"]);
  assert.equal(listInboxStates(1, ["t-native"])[0].session?.nativeSessionId, "native-new");
});

test("revoking the key closes its open stream at the next update", async () => {
  const { publishInboxChange } = await import("../lib/inbox-events" + ".ts");
  const { deleteApiKey } = await import("../lib/db" + ".ts");
  const key = generateApiKey(1, "lost phone", ["inbox:read"]);
  const res = await streamRoute.GET(req("/api/inbox/stream", key.rawKey));
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  let text = "";
  while (!text.includes("event: snapshot")) text += new TextDecoder().decode((await reader.read()).value);
  assert.ok(deleteApiKey(key.record.id, 1));
  publishInboxChange("t-chat");
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    assert.doesNotMatch(new TextDecoder().decode(value), /event: rows/, "no rows after revocation");
  }
});

test("orchestrator decisions and workers: inbox:read lists, inbox:write resolves, other scoped keys are refused", async () => {
  const savedFeatures = process.env.STRANGER_AGENTS_FEATURES;
  process.env.STRANGER_AGENTS_FEATURES = "orchestrator";
  try {
    const { createOrUpsertDecision } = await import("../lib/orchestrator/store" + ".ts");
    const decisionsRoute = await import("../app/api/orchestrator/decisions/route" + ".ts");
    const workersRoute = await import("../app/api/orchestrator/workers/route" + ".ts");
    const resolveRoute = await import("../app/api/orchestrator/decisions/[id]/resolve/route" + ".ts");
    const { decision } = createOrUpsertDecision({
      threadId: "t-chat", userId: 1, workerThreadId: null, sourceKey: null, title: "Ship it?", problem: "Release now or wait",
      options: [{ label: "Now" }, { label: "Wait" }], recommendedIndex: 0, recommendationReason: null,
      priority: "normal", reversibility: "reversible", category: null, confidence: null, evidence: [],
    });

    for (const key of [readKey, rwKey, unscopedKey]) {
      assert.equal((await decisionsRoute.GET(req("/api/orchestrator/decisions?threadId=t-chat", key))).status, 200);
      assert.equal((await workersRoute.GET(req("/api/orchestrator/workers?threadId=t-chat", key))).status, 200);
    }
    assert.equal((await decisionsRoute.GET(req("/api/orchestrator/decisions?threadId=t-chat", workerKey))).status, 401);
    assert.equal((await decisionsRoute.GET(req("/api/orchestrator/decisions?threadId=t-chat", otherRwKey))).status, 403);

    const resolve = (key: string) =>
      resolveRoute.POST(req(`/api/orchestrator/decisions/${decision.id}/resolve`, key, { method: "POST", body: JSON.stringify({ chosenIndex: 1, notifyThread: false }), headers: { "Content-Type": "application/json" } }), { params: Promise.resolve({ id: decision.id }) });
    assert.equal((await resolve(readKey)).status, 401);
    assert.equal((await resolve(otherRwKey)).status, 403);
    assert.equal((await resolve(rwKey)).status, 200);
    assert.equal((await resolve(rwKey)).status, 409);
  } finally {
    if (savedFeatures === undefined) delete process.env.STRANGER_AGENTS_FEATURES;
    else process.env.STRANGER_AGENTS_FEATURES = savedFeatures;
  }
});
