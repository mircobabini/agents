// chat.team_read: any signed-in member reads another member's chat by link, read-only.
// Proves reads work, every write path refuses, holds (private, admin-only workspace) apply
// on the next request, and with the setting off nothing changes.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "chat-team-read-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude-default");
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.FAKE_HERDR_BY_SOCKET = "1";
process.env.STRANGER_AGENTS_FEATURES = "sessions";
process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
process.env.GOOGLE_ALLOWED_DOMAINS = "example.com";
(process.env as Record<string, string>).NODE_ENV = "test";
const sockA = join(tmp, "default.sock");
const sockB = join(tmp, "botley.sock");
process.env.HERDR_SOCKET = sockA;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const projA = join(tmp, "proj-a");
const projB = join(tmp, "proj-b");
for (const d of [projA, projB, join(projB, "artifacts"), join(tmp, "config")]) mkdirSync(d, { recursive: true });
writeFileSync(join(projB, "artifacts", "report.md"), "workspace report");
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [
    { id: "claude", label: "Claude Code", kind: "claude", models: [], args: [] },
    { id: "shell", label: "Shell", kind: null, models: [] },
  ],
  servers: { botley: { socket: sockB, claudeProjectsDir: join(tmp, "claude-botley"), defaultCwd: projB, runAs: "botley", fileHelper: "/bin/false" } },
}));
process.chdir(tmp);

const { getDb, createThread, insertApiKey, upsertArtifactByPath, upsertMessage, getThread } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const { setFeatureOverride } = await import("../lib/features" + ".ts");
const access = await import("../lib/chat-read-access" + ".ts");
const threadRoute = await import("../app/api/threads/[id]/route" + ".ts");
const privateRoute = await import("../app/api/threads/[id]/private/route" + ".ts");
const messagesRoute = await import("../app/api/threads/[id]/messages/route" + ".ts");
const artifactsRoute = await import("../app/api/threads/[id]/artifacts/route" + ".ts");
const artifactRoute = await import("../app/api/threads/[id]/artifacts/[artifactId]/route" + ".ts");
const attachmentsRoute = await import("../app/api/threads/[id]/attachments/route" + ".ts");
const clearRoute = await import("../app/api/threads/[id]/clear/route" + ".ts");
const compactRoute = await import("../app/api/threads/[id]/compact/route" + ".ts");
const checkpointRoute = await import("../app/api/threads/[id]/checkpoint/route" + ".ts");
const linksRoute = await import("../app/api/threads/[id]/published-links/route" + ".ts");
const wsArtifactsRoute = await import("../app/api/threads/[id]/workspace-artifacts/route" + ".ts");
const wsChangesRoute = await import("../app/api/threads/[id]/workspace-changes/route" + ".ts");
const chatRoute = await import("../app/api/chat/route" + ".ts");
const steerRoute = await import("../app/api/chat/steer/route" + ".ts");
const stopRoute = await import("../app/api/chat/stop/route" + ".ts");
const marksRoute = await import("../app/api/inbox/marks/route" + ".ts");
const threadsRoute = await import("../app/api/threads/route" + ".ts");
const sessionRoute = await import("../app/api/sessions/[threadId]/route" + ".ts");
const transcriptRoute = await import("../app/api/sessions/[threadId]/transcript/route" + ".ts");
const screenRoute = await import("../app/api/sessions/[threadId]/screen/route" + ".ts");
const promptRoute = await import("../app/api/sessions/[threadId]/prompt/route" + ".ts");
const inputRoute = await import("../app/api/sessions/[threadId]/input/route" + ".ts");
const keysRoute = await import("../app/api/sessions/[threadId]/keys/route" + ".ts");
const answerRoute = await import("../app/api/sessions/[threadId]/answer/route" + ".ts");
const summaryRoute = await import("../app/api/sessions/[threadId]/summary/route" + ".ts");
const resumeRoute = await import("../app/api/sessions/[threadId]/resume/route" + ".ts");
const githubRoute = await import("../app/api/sessions/[threadId]/github/route" + ".ts");
const closeCheckRoute = await import("../app/api/sessions/[threadId]/close-check/route" + ".ts");
const streamRoute = await import("../app/api/chat/[id]/stream/route" + ".ts");
const { startTurn, runTurn } = await import("../lib/chat-turns" + ".ts");
const jobsHttp = await import("../lib/jobs/http" + ".ts");
const jobsSvc = await import("../lib/jobs/service" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
const user = (id: number, email: string, role: string, invited = 0) => {
  db.prepare("INSERT INTO users (id, email, name, role, invited) VALUES (?, ?, ?, ?, ?)").run(id, email, email.split("@")[0], role, invited);
  insertApiKey({ id: `k${id}`, userId: id, name: "t", keyHash: hashApiKey(`fg_key${id}`), keyPrefix: "fg_key" });
};
const ADMIN = 1, OWNER = 8, VIEWER = 9, OUTSIDER = 10;
user(ADMIN, "admin@example.com", "admin");
user(OWNER, "owner@example.com", "member");
user(VIEWER, "viewer@example.com", "member");
user(OUTSIDER, "guest@elsewhere.test", "member", 1);
const LATER = 11; // a member promoted to admin mid-test
user(LATER, "pat@example.com", "member");

const harnesses = [{ id: "claude" }, { id: "shell" }];
const addWs = db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, NULL, 'ready', ?, 1)");
// Opened to the owner only (not the viewer): readable chats, but its files stay closed to the viewer.
addWs.run("ws-team", "Team", projB, JSON.stringify({ sessions: { harnesses, server: "botley", users: [OWNER] } }));
// Nobody listed: admin-only.
addWs.run("ws-admin", "Admin", projA, JSON.stringify({ sessions: { harnesses } }));
// Only an admin listed: still admin-only.
addWs.run("ws-admin-listed", "Admin listed", projA, JSON.stringify({ sessions: { harnesses, server: "botley", users: [ADMIN] } }));
// The reader is listed too: they may open its files.
addWs.run("ws-both", "Both", projB, JSON.stringify({ sessions: { harnesses, server: "botley", users: [OWNER, VIEWER] } }));

const req = (uid: number, url: string, init: { method?: string; body?: unknown } = {}) => new Request(`http://x${url}`, {
  method: init.method ?? "GET",
  headers: { authorization: `Bearer fg_key${uid}`, "content-type": "application/json" },
  body: init.body === undefined ? undefined : JSON.stringify(init.body),
});
const p = <T,>(v: T) => ({ params: Promise.resolve(v) });
const teamRead = (on: boolean) => setFeatureOverride(access.TEAM_READ_FEATURE, on, "test");

function ownerChat(opts: { workspaceId?: string } = {}) {
  const id = createThread({ userId: OWNER, title: "owner's chat", workspaceId: opts.workspaceId }).id;
  upsertMessage({ id: `${id}-u`, threadId: id, role: "user", parts: [{ type: "text", text: "how do I prompt this?" }] });
  upsertMessage({ id: `${id}-a`, threadId: id, role: "assistant", parts: [{ type: "text", text: "like this" }] });
  const art = upsertArtifactByPath(id, "notes.md", { title: "notes", content: "artifact body" });
  return { id, artifactId: art.id };
}
const getThreadAs = (uid: number, id: string) => threadRoute.GET(req(uid, `/api/threads/${id}`), p({ id }));

beforeEach(() => {
  teamRead(false);
  for (const s of [sockA, sockB]) {
    writeFileSync(`${s}.json`, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs: [], panes: [] }));
    writeFileSync(`${s}.log`, "");
  }
});

// ── setting off: nothing changes ─────────────────────────────────

test("setting off: another member's chat is 403 on every read route, as before; admins still read", async () => {
  const { id, artifactId } = ownerChat();
  assert.equal((await getThreadAs(VIEWER, id)).status, 403);
  assert.equal((await artifactsRoute.GET(req(VIEWER, `/api/threads/${id}/artifacts`), p({ id }))).status, 403);
  assert.equal((await artifactRoute.GET(req(VIEWER, "/"), p({ id, artifactId }))).status, 403);
  assert.equal((await attachmentsRoute.GET(req(VIEWER, "/"), p({ id }))).status, 403);
  assert.ok([403, 404].includes((await linksRoute.GET(req(VIEWER, "/"), p({ id }))).status), "403, or 404 with published links off");
  const admin = await getThreadAs(ADMIN, id);
  assert.equal(admin.status, 200);
  assert.equal((await admin.json()).access.readOnly, true);
  assert.equal((await getThreadAs(OWNER, id)).status, 200);
});

test("setting off: admins read another member's harness transcript read-only (no pane/input); non-admins stay 404", async () => {
  const dir = join(tmp, "claude-default", "proj");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "00000000-0000-4000-8000-000000000002.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-11-01T00:00:00Z", cwd: projB, message: { role: "user", content: "owner's prompt" } })}\n`);
  const id = createThread({ userId: OWNER, title: "t", workspaceId: "ws-team" }).id;
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, transcript_source, transcript_path, pending_prompt, closed_at) VALUES (?, 'w1:p1', 'claude', ?, 'ws-team', 'claude', ?, 'queued secret', '2026-11-01 00:00:00')").run(id, projB, file);

  const state = await sessionRoute.GET(req(ADMIN, "/"), p({ threadId: id }));
  assert.equal(state.status, 200);
  const s = await state.json() as { session: Record<string, unknown>; pane: unknown; viewer: boolean };
  assert.equal(s.viewer, true);
  assert.equal(s.pane, null);
  assert.equal(s.session.cwd, "");
  assert.equal(s.session.pending_prompt, undefined);
  assert.equal(s.session.pane_id, undefined);

  const tr = await transcriptRoute.GET(req(ADMIN, "/"), p({ threadId: id }));
  assert.equal(tr.status, 200);
  const items = (await tr.json() as { items: Array<{ text: string }> }).items;
  assert.ok(items.some((it) => it.text.includes("owner's prompt")));

  const t = { threadId: id };
  const post = (body: unknown) => req(ADMIN, "/", { method: "POST", body });
  for (const [name, res] of [
    ["screen", await screenRoute.GET(req(ADMIN, "/"), p(t))],
    ["prompt", await promptRoute.POST(post({ text: "pwned" }), p(t))],
    ["keys", await keysRoute.POST(post({ keys: ["Enter"] }), p(t))],
    ["answer", await answerRoute.POST(post({ text: "1" }), p(t))],
    ["DELETE session", await sessionRoute.DELETE(req(ADMIN, "/", { method: "DELETE" }), p(t))],
  ] as Array<[string, Response]>) assert.equal(res.status, 404, `${name}: ${res.status}`);

  assert.equal((await sessionRoute.GET(req(VIEWER, "/"), p(t))).status, 404);
  assert.equal((await transcriptRoute.GET(req(VIEWER, "/"), p(t))).status, 404);
});

// ── setting on: read, never write ───────────────────────────────

test("setting on: a member reads the transcript, artifacts and attachments, labeled with the owner's name", async () => {
  teamRead(true);
  const { id, artifactId } = ownerChat();
  const res = await getThreadAs(VIEWER, id);
  assert.equal(res.status, 200);
  const body = await res.json() as { messages: unknown[]; artifacts: unknown[]; access: Record<string, unknown> };
  assert.equal(body.messages.length, 2);
  assert.equal(body.artifacts.length, 1);
  assert.deepEqual(body.access, { isOwner: false, isAdmin: false, canWrite: false, readOnly: true, ownerName: "owner" });
  assert.equal((await artifactsRoute.GET(req(VIEWER, "/"), p({ id }))).status, 200);
  assert.equal((await artifactRoute.GET(req(VIEWER, "/"), p({ id, artifactId }))).status, 200);
  assert.equal((await attachmentsRoute.GET(req(VIEWER, "/"), p({ id }))).status, 200);
  // The owner's own view has no ownerName, but says whether others can read it.
  const own = (await (await getThreadAs(OWNER, id)).json()).access;
  assert.equal(own.ownerName, undefined);
  assert.equal(own.readHold, null);
});

test("setting on: every write route refuses a reader and changes nothing", async () => {
  teamRead(true);
  const { id, artifactId } = ownerChat();
  const json = (method: string, body?: unknown) => req(VIEWER, `/api/threads/${id}`, { method, body });
  const refusals: Array<[string, Response]> = [
    ["PATCH thread", await threadRoute.PATCH(json("PATCH", { title: "renamed", starred: 1, projectId: null }), p({ id }))],
    ["DELETE thread", await threadRoute.DELETE(json("DELETE"), p({ id }))],
    ["PUT private", await privateRoute.PUT(json("PUT", { private: true }), p({ id }))],
    ["POST messages", await messagesRoute.POST(json("POST", { messages: [{ id: "x", role: "user", parts: [{ type: "text", text: "pwned" }] }] }), p({ id }))],
    ["POST artifacts", await artifactsRoute.POST(json("POST", { path: "x.md", content: "x" }), p({ id }))],
    ["PATCH artifact", await artifactRoute.PATCH(json("PATCH", { content: "pwned" }), p({ id, artifactId }))],
    ["DELETE artifact", await artifactRoute.DELETE(json("DELETE"), p({ id, artifactId }))],
    ["POST clear", await clearRoute.POST(json("POST", {}), p({ id }))],
    ["POST compact", await compactRoute.POST(json("POST", {}), p({ id }))],
    ["POST checkpoint", await checkpointRoute.POST(json("POST", {}), p({ id }))],
    ["POST published-links", await linksRoute.POST(json("POST", { code: "abc" }), p({ id }))],
    ["DELETE published-links", await linksRoute.DELETE(json("DELETE", { code: "abc" }), p({ id }))],
    ["POST chat (send a prompt)", await chatRoute.POST(req(VIEWER, "/api/chat", { method: "POST", body: { threadId: id, messages: [{ id: "m", role: "user", parts: [{ type: "text", text: "pwned" }] }] } }))],
    ["POST chat/steer", await steerRoute.POST(req(VIEWER, "/api/chat/steer", { method: "POST", body: { threadId: id, text: "steer" } }))],
    ["POST chat/stop", await stopRoute.POST(req(VIEWER, "/api/chat/stop", { method: "POST", body: { threadId: id } }))],
    ["POST inbox/marks", await marksRoute.POST(req(VIEWER, "/api/inbox/marks", { method: "POST", body: { threadId: id, action: "archive" } }))],
  ];
  for (const [name, res] of refusals) assert.ok(res.status === 403 || res.status === 404, `${name}: ${res.status}`);
  const after = getThread(id)!;
  assert.equal(after.title, "owner's chat");
  assert.equal(after.is_private, null, "still the default");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?").get(id)!.n, 2);
  assert.equal((db.prepare("SELECT content FROM artifacts WHERE id = ?").get(artifactId) as { content: string }).content, "artifact body");
});

test("setting on: steer was open to any signed-in user before; now only the owner", async () => {
  teamRead(false);
  const { id } = ownerChat();
  const res = await steerRoute.POST(req(VIEWER, "/api/chat/steer", { method: "POST", body: { threadId: id, text: "steer" } }));
  assert.equal(res.status, 403);
  const own = await steerRoute.POST(req(OWNER, "/api/chat/steer", { method: "POST", body: { threadId: id, text: "steer" } }));
  assert.equal(own.status, 200);
  assert.equal((await own.json()).status, "no-active-stream");
});

test("setting on: other people's chats never appear in the reader's own list", async () => {
  teamRead(true);
  ownerChat();
  const mine = createThread({ userId: VIEWER, title: "viewer's own" }).id;
  const list = await (await threadsRoute.GET(req(VIEWER, "/api/threads"))).json() as Array<{ id: string }> | { threads: Array<{ id: string }> };
  const ids = (Array.isArray(list) ? list : list.threads).map((t) => t.id);
  assert.deepEqual(ids, [mine]);
});

test("setting on: invited outside collaborators can't read, and get the same 404 as a missing chat", async () => {
  teamRead(true);
  const { id } = ownerChat();
  const missing = await getThreadAs(OUTSIDER, "doesnotexist");
  const res = await getThreadAs(OUTSIDER, id);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), await missing.json());
});

test("setting on: a reader can't see the workspace's files unless they could work there themselves", async () => {
  teamRead(true);
  const { id } = ownerChat({ workspaceId: "ws-team" });
  assert.equal((await getThreadAs(VIEWER, id)).status, 200, "the chat itself is readable");
  assert.equal((await wsArtifactsRoute.GET(req(VIEWER, "/"), p({ id }))).status, 403);
  assert.equal((await wsArtifactsRoute.GET(req(VIEWER, "/?read=artifacts/report.md"), p({ id }))).status, 403);
  assert.equal((await wsChangesRoute.GET(req(VIEWER, "/"), p({ id }))).status, 403);
  assert.equal((await wsArtifactsRoute.PUT(req(VIEWER, "/", { method: "PUT", body: { path: "artifacts/x.md", content: "x" } }), p({ id }))).status, 403);
});

// ── harness sessions ─────────────────────────────────────────────

test("harness chat: a reader gets the transcript and a stripped session row; never the screen or any input", async () => {
  teamRead(true);
  const dir = join(tmp, "claude-default", "proj");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "00000000-0000-4000-8000-000000000001.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-11-01T00:00:00Z", cwd: projB, message: { role: "user", content: "owner's prompt" } })}\n`);
  const id = createThread({ userId: OWNER, title: "t", workspaceId: "ws-team" }).id;
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, transcript_source, transcript_path, pending_prompt, closed_at) VALUES (?, 'w1:p1', 'claude', ?, 'ws-team', 'claude', ?, 'queued secret', '2026-11-01 00:00:00')").run(id, projB, file);

  const state = await sessionRoute.GET(req(VIEWER, "/"), p({ threadId: id }));
  assert.equal(state.status, 200);
  const s = await state.json() as { session: Record<string, unknown>; pane: unknown; viewer: boolean };
  assert.equal(s.viewer, true);
  assert.equal(s.pane, null);
  assert.equal(s.session.cwd, "");
  assert.equal(s.session.pending_prompt, undefined);
  assert.equal(s.session.pane_id, undefined);

  const tr = await transcriptRoute.GET(req(VIEWER, "/"), p({ threadId: id }));
  assert.equal(tr.status, 200, await tr.clone().text());
  const items = (await tr.json() as { items: Array<{ text: string }> }).items;
  assert.ok(items.some((it) => it.text.includes("owner's prompt")));

  const t = { threadId: id };
  const post = (body: unknown) => req(VIEWER, "/", { method: "POST", body });
  for (const [name, res] of [
    ["screen", await screenRoute.GET(req(VIEWER, "/"), p(t))],
    ["summary", await summaryRoute.GET(req(VIEWER, "/"), p(t))],
    ["close-check", await closeCheckRoute.GET(req(VIEWER, "/"), p(t))],
    ["github", await githubRoute.GET(req(VIEWER, "/"), p(t))],
    ["prompt", await promptRoute.POST(post({ text: "pwned" }), p(t))],
    ["input", await inputRoute.POST(post({ input: "x" }), p(t))],
    ["keys", await keysRoute.POST(post({ keys: ["Enter"] }), p(t))],
    ["answer", await answerRoute.POST(post({ text: "1" }), p(t))],
    ["resume", await resumeRoute.POST(post({}), p(t))],
    ["DELETE session", await sessionRoute.DELETE(req(VIEWER, "/", { method: "DELETE" }), p(t))],
  ] as Array<[string, Response]>) assert.equal(res.status, 404, `${name}: ${res.status}`);
  assert.ok(!(await import("node:fs")).readFileSync(`${sockA}.log`, "utf8").includes("pwned"), "nothing typed into the pane");
});

// ── holds ────────────────────────────────────────────────────────

test("private: owner or admin can mark and unmark; a reader's next request is refused, then allowed again", async () => {
  teamRead(true);
  const { id, artifactId } = ownerChat();
  assert.equal((await getThreadAs(VIEWER, id)).status, 200, "page open");
  const mark = (uid: number, value: boolean) => privateRoute.PUT(req(uid, "/", { method: "PUT", body: { private: value } }), p({ id }));
  assert.equal((await mark(OWNER, true)).status, 200);
  assert.equal((await getThreadAs(VIEWER, id)).status, 404, "next request refused, as if missing");
  assert.equal((await artifactRoute.GET(req(VIEWER, "/"), p({ id, artifactId }))).status, 404);
  assert.equal((await attachmentsRoute.GET(req(VIEWER, "/"), p({ id }))).status, 404);
  assert.equal((await getThreadAs(ADMIN, id)).status, 200, "admins still read private chats");
  assert.equal((await getThreadAs(OWNER, id)).status, 200);
  assert.equal((await mark(ADMIN, false)).status, 200, "an admin can unmark");
  assert.equal((await getThreadAs(VIEWER, id)).status, 200);
  assert.equal((await mark(ADMIN, true)).status, 200, "an admin can mark");
  assert.equal((await getThreadAs(VIEWER, id)).status, 404);
  assert.equal((await mark(OWNER, false)).status, 200);
  assert.equal((await privateRoute.PUT(req(OWNER, "/", { method: "PUT", body: { private: "yes" } }), p({ id }))).status, 400);
});

test("private: marking doesn't move the chat in lists (updated_at unchanged)", async () => {
  const { id } = ownerChat();
  const before = getThread(id)!.updated_at;
  await privateRoute.PUT(req(OWNER, "/", { method: "PUT", body: { private: true } }), p({ id }));
  assert.equal(getThread(id)!.updated_at, before);
});

test("private harness chat: transcript refused for readers, still open to admins under the setting", async () => {
  teamRead(true);
  const id = createThread({ userId: OWNER, title: "t", workspaceId: "ws-team" }).id;
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, closed_at) VALUES (?, '', 'claude', ?, 'ws-team', '2026-11-01 00:00:00')").run(id, projB);
  assert.equal((await sessionRoute.GET(req(VIEWER, "/"), p({ threadId: id }))).status, 200);
  await privateRoute.PUT(req(OWNER, "/", { method: "PUT", body: { private: true } }), p({ id }));
  assert.equal((await sessionRoute.GET(req(VIEWER, "/"), p({ threadId: id }))).status, 404);
  assert.equal((await transcriptRoute.GET(req(VIEWER, "/"), p({ threadId: id }))).status, 404);
  assert.equal((await sessionRoute.GET(req(ADMIN, "/"), p({ threadId: id }))).status, 200);
});

test("admin-only workspace: chats bound to it (or whose session ran there) are never readable by members", async () => {
  teamRead(true);
  const bound = ownerChat({ workspaceId: "ws-admin" }).id;
  assert.equal((await getThreadAs(VIEWER, bound)).status, 404);
  assert.equal((await getThreadAs(ADMIN, bound)).status, 200);
  assert.equal((await (await getThreadAs(OWNER, bound)).json()).access.readHold, "admin_workspace", "the owner sees why");
  const viaSession = ownerChat().id;
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, closed_at) VALUES (?, '', 'shell', ?, 'ws-admin', '2026-11-01 00:00:00')").run(viaSession, projA);
  assert.equal((await getThreadAs(VIEWER, viaSession)).status, 404);
  assert.equal((await sessionRoute.GET(req(VIEWER, "/"), p({ threadId: viaSession }))).status, 404);
  // The same holds for the older API-only `shared` flag.
  db.prepare("UPDATE threads SET shared = 1 WHERE id = ?").run(bound);
  teamRead(false);
  assert.equal((await getThreadAs(VIEWER, bound)).status, 404);
});

test("admin-only workspace rule: no non-admin listed, or listed on a server that isn't runAs", () => {
  const ws = (meta: unknown) => ({ kind: "linked", root_path: projA, meta: JSON.stringify(meta) });
  const nonAdmin = (id: number) => id === OWNER || id === VIEWER;
  return import("../lib/sessions/workspace-config" + ".ts").then((cfg) => {
    assert.equal(cfg.isAdminOnlyWorkspace(ws({ sessions: { harnesses } }), ["botley"], nonAdmin), true);
    assert.equal(cfg.isAdminOnlyWorkspace(ws({ sessions: { harnesses, server: "botley", users: [OWNER] } }), ["botley"], nonAdmin), false);
    assert.equal(cfg.isAdminOnlyWorkspace(ws({ sessions: { harnesses, server: "botley", allUsers: true } }), ["botley"], nonAdmin), false);
    assert.equal(cfg.isAdminOnlyWorkspace(ws({ sessions: { harnesses, server: "botley", users: [ADMIN] } }), ["botley"], nonAdmin), true, "only an admin listed");
    assert.equal(cfg.isAdminOnlyWorkspace(ws({ sessions: { harnesses, server: "botley", users: [ADMIN, 77] } }), ["botley"], nonAdmin), true, "an admin and a deleted user");
    assert.equal(cfg.isAdminOnlyWorkspace(ws({ sessions: { harnesses, server: "botley", users: [ADMIN, OWNER] } }), ["botley"], nonAdmin), false, "any non-admin opens it");
    assert.equal(cfg.isAdminOnlyWorkspace(ws({ sessions: { harnesses, server: "botley", users: [OWNER] } }), [], nonAdmin), true, "runAs removed");
    assert.equal(cfg.isAdminOnlyWorkspace(ws({ sessions: { harnesses, users: [OWNER] } }), ["botley"], nonAdmin), true, "default server");
    assert.equal(cfg.isAdminOnlyWorkspace(null, ["botley"], nonAdmin), true, "missing workspace");
  });
});

test("turning the setting off closes an open reader's view on the next request", async () => {
  teamRead(true);
  const { id } = ownerChat();
  assert.equal((await getThreadAs(VIEWER, id)).status, 200);
  teamRead(false);
  assert.equal((await getThreadAs(VIEWER, id)).status, 403);
});

test("changing the id reaches only chats the reader could open anyway", async () => {
  teamRead(true);
  const open = ownerChat().id;
  const priv = ownerChat().id;
  await privateRoute.PUT(req(OWNER, "/", { method: "PUT", body: { private: true } }), p({ id: priv }));
  const admins = createThread({ userId: ADMIN, title: "admin's", workspaceId: "ws-admin" }).id;
  assert.equal((await getThreadAs(VIEWER, open)).status, 200);
  // Held chats answer exactly like a missing one, so probing ids learns nothing.
  const missing = await getThreadAs(VIEWER, "doesnotexist");
  for (const held of [priv, admins]) {
    const res = await getThreadAs(VIEWER, held);
    assert.equal(res.status, missing.status);
    assert.deepEqual(await res.json(), await missing.clone().json());
  }
  assert.equal(missing.status, 404);
});

test("write routes: a caller who can't read the chat gets the same 404 as for a missing one", async () => {
  teamRead(true);
  const priv = ownerChat().id;
  await privateRoute.PUT(req(OWNER, "/", { method: "PUT", body: { private: true } }), p({ id: priv }));
  const admins = createThread({ userId: ADMIN, title: "admin's", workspaceId: "ws-admin" }).id;
  const open = ownerChat().id;
  const writes = (uid: number, id: string): Array<[string, Promise<Response>]> => {
    const json = (method: string, body?: unknown) => req(uid, `/api/threads/${id}`, { method, body });
    return [
      ["PATCH thread", threadRoute.PATCH(json("PATCH", { title: "renamed" }), p({ id }))],
      ["DELETE thread", threadRoute.DELETE(json("DELETE"), p({ id }))],
      ["POST messages", messagesRoute.POST(json("POST", { messages: [] }), p({ id }))],
      ["POST clear", clearRoute.POST(json("POST", {}), p({ id }))],
      ["PUT private", privateRoute.PUT(json("PUT", { private: false }), p({ id }))],
    ];
  };
  const answers = (uid: number, id: string) =>
    Promise.all(writes(uid, id).map(async ([name, r]) => { const res = await r; return { name, status: res.status, body: await res.json() }; }));
  const cases: Array<[number, string, string]> = [[VIEWER, priv, "private"], [VIEWER, admins, "admin-only workspace"], [OUTSIDER, open, "invited outsider"]];
  for (const [uid, id, why] of cases) {
    const missing = await answers(uid, "doesnotexist");
    const got = await answers(uid, id);
    got.forEach((g, i) => assert.deepEqual(g, missing[i], `${why}, ${g.name}`));
    assert.equal(got[0].status, 404);
  }
  // A reader who can see the chat still gets a plain 403 on writes: nothing to hide from them.
  assert.equal((await threadRoute.PATCH(req(VIEWER, "/", { method: "PATCH", body: { title: "x" } }), p({ id: open }))).status, 403);
  assert.equal(getThread(priv)!.title, "owner's chat");
  assert.equal(getThread(priv)!.is_private, 1);
  // Setting off: other members keep the 403 they always got.
  teamRead(false);
  assert.equal((await threadRoute.PATCH(req(VIEWER, "/", { method: "PATCH", body: { title: "x" } }), p({ id: open }))).status, 403);
});

test("legacy chats with no owner (or a deleted owner) fail closed: held from members, open to admins", async () => {
  teamRead(true);
  const orphan = ownerChat().id;
  db.prepare("UPDATE threads SET user_id = NULL WHERE id = ?").run(orphan);
  const ghost = ownerChat().id;
  db.prepare("UPDATE threads SET user_id = 9999 WHERE id = ?").run(ghost);
  for (const id of [orphan, ghost]) {
    assert.equal((await getThreadAs(VIEWER, id)).status, 404);
    assert.equal(access.nonAdminReadHold(getThread(id)!), "private");
    assert.deepEqual(access.privateState(getThread(id)!), { private: true, privateDefault: true });
    const admin = await getThreadAs(ADMIN, id);
    assert.equal(admin.status, 200);
    assert.equal((await admin.json()).access.privateDefault, true);
  }
  // An admin may still open one deliberately.
  assert.equal((await privateRoute.PUT(req(ADMIN, "/", { method: "PUT", body: { private: false } }), p({ id: orphan }))).status, 200);
  assert.equal((await getThreadAs(VIEWER, orphan)).status, 200);
});

test("live stream: a check that throws cuts the stream (fail closed), from the timer or before a chunk", async () => {
  // Timer path: a quiet source, and the check starts throwing.
  let broken = false;
  const quiet = new ReadableStream<string>({ start() { /* never emits */ } });
  const cut = access.cutWhenUnreadable(quiet, () => { if (broken) throw new Error("database is locked"); return true; }, 20).getReader();
  broken = true;
  const timed = await Promise.race([cut.read(), new Promise((r) => setTimeout(() => r("timeout"), 1000))]);
  assert.deepEqual(timed, { done: true, value: undefined });
  // Chunk path: the check throws as a chunk arrives; the chunk is never delivered.
  const busy = new ReadableStream<string>({ start(c) { c.enqueue("secret"); } });
  const r2 = access.cutWhenUnreadable(busy, () => { throw new Error("database is locked"); }, 60_000).getReader();
  assert.deepEqual(await r2.read(), { done: true, value: undefined });
});

test("creating a thread with another user's id doesn't return their row", async () => {
  const { id } = ownerChat();
  const res = await threadsRoute.POST(req(VIEWER, "/api/threads", { method: "POST", body: { id, title: "x" } }));
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Conflict" });
  const own = await threadsRoute.POST(req(OWNER, "/api/threads", { method: "POST", body: { id, title: "x" } }));
  assert.equal(own.status, 409);
  assert.equal((await own.json()).id, id, "the owner's idempotent retry still gets the row");
});

// ── review fixes ─────────────────────────────────────────────────

test("a workspace that lists only an admin is admin-only: its chats stay hidden from members", async () => {
  teamRead(true);
  const id = ownerChat({ workspaceId: "ws-admin-listed" }).id;
  assert.equal((await getThreadAs(VIEWER, id)).status, 404);
  assert.equal((await (await getThreadAs(OWNER, id)).json()).access.readHold, "admin_workspace");
});

test("a reader listed on the chat's workspace may open its files", async () => {
  teamRead(true);
  const id = ownerChat({ workspaceId: "ws-both" }).id;
  assert.equal(access.teamReaderMayUseWorkspace("ws-both", VIEWER), true);
  assert.equal(access.teamReaderMayUseWorkspace("ws-team", VIEWER), false);
  const list = await wsArtifactsRoute.GET(req(VIEWER, "/"), p({ id }));
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json() as { files: Array<{ path: string }> }).files.map((f) => f.path), ["artifacts/report.md"]);
  assert.equal((await wsChangesRoute.GET(req(VIEWER, "/"), p({ id }))).status, 200);
  assert.equal((await wsArtifactsRoute.PUT(req(VIEWER, "/", { method: "PUT", body: { path: "artifacts/x.md", content: "x" } }), p({ id }))).status, 403, "still no writes");
});

test("admin chats start private: refused to members until the admin opens one, and that choice sticks", async () => {
  teamRead(true);
  const plain = createThread({ userId: ADMIN, title: "admin plain" }).id;
  assert.equal((await getThreadAs(VIEWER, plain)).status, 404, "private by default");
  const state = (await (await getThreadAs(ADMIN, plain)).json()).access;
  assert.equal(state.private, true);
  assert.equal(state.privateDefault, true);
  const opened = await privateRoute.PUT(req(ADMIN, "/", { method: "PUT", body: { private: false } }), p({ id: plain }));
  assert.deepEqual(await opened.json(), { private: false, privateDefault: false });
  assert.equal((await getThreadAs(VIEWER, plain)).status, 200, "opened by the admin");
  assert.equal(getThread(plain)!.is_private, 0);

  // Members' chats are unchanged: readable by default.
  const member = ownerChat().id;
  assert.equal((await getThreadAs(VIEWER, member)).status, 200);
  const own = (await (await getThreadAs(OWNER, member)).json()).access;
  assert.equal(own.private, false);
  assert.equal(own.privateDefault, false);

  // An admin-only workspace still wins over an explicit open.
  const inWs = createThread({ userId: ADMIN, title: "admin ws", workspaceId: "ws-admin" }).id;
  await privateRoute.PUT(req(ADMIN, "/", { method: "PUT", body: { private: false } }), p({ id: inWs }));
  assert.equal((await getThreadAs(VIEWER, inWs)).status, 404);

  // The legacy shared flag doesn't get around the default either.
  const shared = createThread({ userId: ADMIN, title: "admin shared" }).id;
  db.prepare("UPDATE threads SET shared = 1 WHERE id = ?").run(shared);
  teamRead(false);
  assert.equal((await getThreadAs(VIEWER, shared)).status, 404);
});

test("admin default is decided at read time: promotion closes untouched chats, explicit choices stick", async () => {
  teamRead(true);
  const untouched = createThread({ userId: LATER, title: "untouched" }).id;
  const opened = createThread({ userId: LATER, title: "opened" }).id;
  await privateRoute.PUT(req(LATER, "/", { method: "PUT", body: { private: false } }), p({ id: opened }));
  assert.equal((await getThreadAs(VIEWER, untouched)).status, 200);
  db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(LATER);
  try {
    assert.equal((await getThreadAs(VIEWER, untouched)).status, 404, "now an admin's chat: private by default");
    assert.equal((await getThreadAs(VIEWER, opened)).status, 200, "a chat they opened stays open");
  } finally {
    db.prepare("UPDATE users SET role = 'member' WHERE id = ?").run(LATER);
  }
  assert.equal((await getThreadAs(VIEWER, untouched)).status, 200);
});

test("pure: effective private from the stored choice and the owner's role", () => {
  assert.equal(access.effectivePrivate(null, true), true);
  assert.equal(access.effectivePrivate(null, false), false);
  assert.equal(access.effectivePrivate(0, true), false);
  assert.equal(access.effectivePrivate(1, false), true);
});

test("jobs: the legacy shared flag honors private and the admin default", () => {
  const viewer = jobsSvc.getJobUser(VIEWER)!;
  const id = ownerChat().id;
  db.prepare("UPDATE threads SET shared = 1 WHERE id = ?").run(id);
  const run = { thread_id: id, requested_by: OWNER } as Parameters<typeof jobsSvc.canUserReadRun>[1];
  assert.equal(jobsHttp.threadReadable(viewer, id), null);
  assert.equal(jobsSvc.canUserReadRun(viewer, run), true);
  db.prepare("UPDATE threads SET is_private = 1 WHERE id = ?").run(id);
  assert.equal(jobsHttp.threadReadable(viewer, id)?.status, 403);
  assert.equal(jobsSvc.canUserReadRun(viewer, run), false);
  const adminShared = createThread({ userId: ADMIN, title: "a" }).id;
  db.prepare("UPDATE threads SET shared = 1 WHERE id = ?").run(adminShared);
  assert.equal(jobsHttp.threadReadable(viewer, adminShared)?.status, 403);
});

// ── live stream ──────────────────────────────────────────────────

function turnSource() {
  let ctl!: ReadableStreamDefaultController<unknown>;
  const stream = new ReadableStream({ start(c) { ctl = c; } });
  return { stream: stream as ReadableStream<never>, push: (chunk: unknown) => ctl.enqueue(chunk), end: () => ctl.close() };
}
const dec = new TextDecoder();
/** Read SSE text until `until` matches or the stream ends; `ended` tells which. */
async function readSse(reader: ReadableStreamDefaultReader<Uint8Array>, until: (text: string) => boolean, ms = 3000) {
  let text = "";
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const next = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), Math.max(1, deadline - Date.now())))]);
    if (next === null) break;
    if (next.done) return { text, ended: true };
    text += dec.decode(next.value);
    if (until(text)) return { text, ended: false };
  }
  return { text, ended: false };
}

test("live stream: readers get it, held chats 404, and marking private cuts an open stream", async () => {
  teamRead(true);
  const { id } = ownerChat();
  const src = turnSource();
  const turn = startTurn(id, OWNER);
  const run = runTurn(turn, src.stream);
  src.push({ type: "start", messageId: "m-live" });
  src.push({ type: "text-start", id: "x" });
  src.push({ type: "text-delta", id: "x", delta: "first-part" });
  await new Promise((r) => setTimeout(r, 10));

  const res = await streamRoute.GET(req(VIEWER, "/"), p({ id }));
  assert.equal(res.status, 200);
  const viewer = res.body!.getReader();
  assert.match((await readSse(viewer, (t) => t.includes("first-part"))).text, /first-part/);
  const owner = (await streamRoute.GET(req(OWNER, "/"), p({ id }))).body!.getReader();
  await readSse(owner, (t) => t.includes("first-part"));

  await privateRoute.PUT(req(OWNER, "/", { method: "PUT", body: { private: true } }), p({ id }));
  src.push({ type: "text-delta", id: "x", delta: "second-part" });
  const rest = await readSse(viewer, () => false, 2500);
  assert.equal(rest.ended, true, "the reader's stream ends");
  assert.doesNotMatch(rest.text, /second-part/);
  assert.match((await readSse(owner, (t) => t.includes("second-part"))).text, /second-part/, "the owner's continues");
  assert.equal((await streamRoute.GET(req(VIEWER, "/"), p({ id }))).status, 404, "and can't reconnect");

  src.end();
  await run;
  await owner.cancel();
});

test("live stream: turning the setting off cuts a quiet reader stream within the check interval", async () => {
  teamRead(true);
  const { id } = ownerChat();
  const src = turnSource();
  const turn = startTurn(id, OWNER);
  const run = runTurn(turn, src.stream);
  src.push({ type: "start", messageId: "m-quiet" });
  await new Promise((r) => setTimeout(r, 10));
  const viewer = (await streamRoute.GET(req(VIEWER, "/"), p({ id }))).body!.getReader();
  await readSse(viewer, (t) => t.includes("m-quiet"));
  teamRead(false);
  const rest = await readSse(viewer, () => false, 2500);
  assert.equal(rest.ended, true);
  assert.equal((await streamRoute.GET(req(VIEWER, "/"), p({ id }))).status, 403);
  src.end();
  await run;
});
