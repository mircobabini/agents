// Project folders the Files view follows: recognition, this chat's own edits (app writes and its
// session log), the runAs helper path, the route gate, and the setting.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as FoldersModule from "../lib/project-folders";
import type * as FocusModule from "../lib/project-focus";
import type * as EditsModule from "../lib/sessions/edited-files";

const repo = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "project-folders-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-project-folders-0123456789";
process.env.STRANGER_AGENTS_FEATURES = "sessions,workspace.views,workspace.project_focus";
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude");
process.env.CODEX_SESSIONS_DIR = join(tmp, "codex");
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.HERDR_SOCKET = join(tmp, "default.sock");
process.env.STRANGER_AGENTS_SUDO = fileURLToPath(new URL("./fixtures/fake-sudo.mjs", import.meta.url));
process.env.FAKE_SUDO_LOG = join(tmp, "sudo.log");
(process.env as Record<string, string>).NODE_ENV = "test";
const rootsFile = join(tmp, "etc", "workspace-roots");
process.env.WORKSPACE_FILES_HELPER_ROOTS = rootsFile;

// Two workspaces: one the service user reads directly, one on a runAs server (read through the helper).
const root = join(tmp, "ws");
const isolated = join(tmp, "ws-iso");
mkdirSync(isolated, { recursive: true });
mkdirSync(join(tmp, "etc"), { recursive: true, mode: 0o755 });
writeFileSync(rootsFile, `${isolated}\n`, { mode: 0o644 });
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [{ id: "claude", label: "Claude Code", kind: "claude", models: [], args: [] }],
  servers: { iso: { socket: join(tmp, "iso.sock"), claudeProjectsDir: join(tmp, "claude-iso"), defaultCwd: isolated, runAs: "iso", fileHelper: join(repo, "bin", "workspace-files-helper.mjs") } },
}));
register("../scripts/test-ts-loader.mjs", import.meta.url);
process.chdir(tmp); // config/sessions.json (the runAs server) is read from the cwd

const folders: typeof FoldersModule = await import("../lib/project-folders" + ".ts");
const { chatProjectDirs, workspaceRelative, _resetProjectFocusCache }: typeof FocusModule = await import("../lib/project-focus" + ".ts");
const { editsInLine, sessionEditedFiles }: typeof EditsModule = await import("../lib/sessions/edited-files" + ".ts");
const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const changesRoute = await import("../app/api/threads/[id]/workspace-changes/route" + ".ts");
const wsRoute = await import("../app/api/workspaces/[id]/route" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

test("project folders: projects/<name> by default, configurable roots, [] turns it off", () => {
  assert.deepEqual(folders.projectFoldersOf("{}"), ["projects"]);
  assert.deepEqual(folders.projectFoldersOf(JSON.stringify({ projectFolders: ["content/posts", "../etc", "jobs/"] })), ["content/posts", "jobs"]);
  assert.deepEqual(folders.projectFoldersOf({ projectFolders: [] }), []);
  assert.equal(folders.projectDirOf("projects/launch/images/hero.png", ["projects"]), "projects/launch");
  assert.equal(folders.projectDirOf("projects/.cache/x", ["projects"]), null);
  assert.equal(folders.projectDirOf("notes/projects/x/y.md", ["projects"]), null);
  assert.deepEqual(folders.projectDirsOf(["projects/a/1.md", "README.md", "projects/b/2.md", "projects/a/3.md"], ["projects"]), ["projects/a", "projects/b"]);
  assert.deepEqual(folders.normalizeProjectFolders(["projects", "projects/", " content/posts "]), ["projects", "content/posts"]);
  for (const bad of [["/abs"], ["../up"], ["a/../b"], [".hidden"], "projects", [42], ["pro\njects"], ["a\u0000b"], ["tab\there"]]) {
    assert.throws(() => folders.normalizeProjectFolders(bad), JSON.stringify(bad));
  }
});

test("projectDirOf needs a file inside the folder: a file directly under the root or the root itself isn't a project", () => {
  assert.equal(folders.projectDirOf("projects/README.md", ["projects"]), null);
  assert.equal(folders.projectDirOf("projects/launch", ["projects"]), null);
  assert.equal(folders.projectDirOf("projects", ["projects"]), null);
  assert.equal(folders.projectDirOf("projects/a\nb/x.md", ["projects"]), null);
});

test("session logs: Claude, pi and Codex edit records; reads, shell commands and side chains don't count", () => {
  assert.deepEqual(editsInLine({ type: "assistant", message: { content: [
    { type: "tool_use", name: "Write", input: { file_path: "/w/projects/a/x.md" } },
    { type: "tool_use", name: "MultiEdit", input: { file_path: "/w/projects/b/y.md" } },
    { type: "tool_use", name: "Read", input: { file_path: "/w/projects/c/z.md" } },
    { type: "tool_use", name: "Bash", input: { command: "echo hi > projects/d/q.md" } },
  ] } }), ["/w/projects/a/x.md", "/w/projects/b/y.md"]);
  assert.deepEqual(editsInLine({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "/w/x" } }] } }), []);
  assert.deepEqual(editsInLine({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: { path: "projects/a/x.md" } }] } }), ["projects/a/x.md"]);
  assert.deepEqual(editsInLine({ type: "event_msg", payload: { type: "item_completed", item: { type: "FileChange", changes: { "/w/projects/a/x.md": {}, "/w/projects/b/y.md": {} } } } }), ["/w/projects/a/x.md", "/w/projects/b/y.md"]);
});

test("workspaceRelative: absolute or cwd-relative paths inside the root only", () => {
  assert.equal(workspaceRelative("/srv/ws/projects/a/x.md", "/srv/ws", null), "projects/a/x.md");
  assert.equal(workspaceRelative("projects/a/x.md", "/srv/ws", "/srv/ws"), "projects/a/x.md");
  assert.equal(workspaceRelative("/srv/other/x.md", "/srv/ws", null), null);
  assert.equal(workspaceRelative("../x.md", "/srv/ws", "/srv/ws"), null);
});

const claudeLine = (file: string, ts: string) => JSON.stringify({ type: "assistant", timestamp: ts, message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: file } }] } }) + "\n";

test("session log reads are incremental: new lines are picked up, a half-written line waits", async () => {
  const log = join(tmp, "claude", "inc", "11111111-1111-4111-8111-111111111111.jsonl");
  mkdirSync(join(tmp, "claude", "inc"), { recursive: true });
  writeFileSync(log, claudeLine("/w/projects/a/1.md", "2026-12-01T00:00:00Z"));
  const files = async () => (await sessionEditedFiles({ source: "claude", path: log, server: null })).map((f) => f.path).sort();
  assert.deepEqual(await files(), ["/w/projects/a/1.md"]);
  const next = claudeLine("/w/projects/b/2.md", "2026-12-01T00:01:00Z");
  appendFileSync(log, next.slice(0, 20));
  assert.deepEqual(await files(), ["/w/projects/a/1.md"]);
  appendFileSync(log, next.slice(20));
  assert.deepEqual(await files(), ["/w/projects/a/1.md", "/w/projects/b/2.md"]);
  // A log outside the harness roots is never read.
  writeFileSync(join(tmp, "elsewhere.jsonl"), claudeLine("/w/projects/a/1.md", "2026-12-01T00:00:00Z"));
  assert.deepEqual(await sessionEditedFiles({ source: "claude", path: join(tmp, "elsewhere.jsonl"), server: null }), []);
});

test("overlapping session-log reads do not skip later edits", async (t) => {
  const log = join(tmp, "claude", "inc", "44444444-4444-4444-8444-444444444444.jsonl");
  const line = (n: number) => claudeLine(`/w/projects/a/${n}.md`, "2026-12-01T00:00:00Z");
  writeFileSync(log, line(1));
  const query = { source: "claude", path: log, server: null };
  await sessionEditedFiles(query);
  appendFileSync(log, line(2));
  const herdr = await import("../lib/sessions/herdr.js");
  const fs = herdr.serverFs();
  const open = fs.open.bind(fs);
  let readers = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const mock = t.mock.method(fs, "open", async (path: string, flags: string) => {
    const handle = await open(path, flags);
    return {
      async read(buffer: Buffer, offset: number, length: number, position: number) {
        if (++readers === 2) release();
        await gate;
        return handle.read(buffer, offset, length, position);
      },
      close: () => handle.close(),
    };
  });
  try {
    await Promise.all([sessionEditedFiles(query), sessionEditedFiles(query)]);
  } finally { mock.mock.restore(); }
  appendFileSync(log, line(3) + line(4));
  assert.deepEqual((await sessionEditedFiles(query)).map((f) => f.path).sort(), [1, 2, 3, 4].map((n) => `/w/projects/a/${n}.md`));
});

// ── chatProjectDirs on a readable workspace ──

for (const p of ["projects/launch", "projects/post", "projects/other-chat", "projects/old", "notes"]) mkdirSync(join(root, p), { recursive: true });
writeFileSync(join(root, "projects/README.md"), "x");
const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (1, 'admin@example.com', 'Admin', 'admin', 'team')").run();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (2, 'member@example.com', 'Member', 'member', 'team')").run();
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, meta, created_by) VALUES ('ws-1', 'Acme', 'linked', ?, 'ready', '{}', 1)").run(root);
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, meta, created_by) VALUES ('ws-iso', 'Isolated', 'linked', ?, 'ready', ?, 1)").run(isolated, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }], server: "iso", users: [2] } }));
createThread({ id: "t-admin", userId: 1, workspaceId: "ws-1" });
createThread({ id: "t-other", userId: 1, workspaceId: "ws-1" });
createThread({ id: "t-member", userId: 2, workspaceId: "ws-1" });
const version = db.prepare("INSERT INTO workspace_file_versions (workspace_id, path, content, size, source, thread_id, created_at) VALUES (?, ?, 'x', 1, 'agent', ?, ?)");
version.run("ws-1", "projects/launch/post.md", "t-admin", "2026-12-01 10:00:00");
version.run("ws-1", "projects/README.md", "t-admin", "2026-12-01 11:00:00"); // a file, not a folder
version.run("ws-1", "projects/gone/x.md", "t-admin", "2026-12-01 12:00:00"); // folder deleted since
version.run("ws-1", "projects/old/x.md", "t-admin", ""); // no usable time: sorts last, still counts
version.run("ws-1", "projects/other-chat/x.md", "t-other", "2026-12-01 13:00:00");
// t-admin's own Claude Code session edited projects/post most recently.
const adminLog = join(tmp, "claude", "ws", "22222222-2222-4222-8222-222222222222.jsonl");
mkdirSync(join(tmp, "claude", "ws"), { recursive: true });
writeFileSync(adminLog, claudeLine(join(root, "projects/post/draft.md"), "2026-12-02T09:00:00Z"));
db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, herdr_server, transcript_source, transcript_path) VALUES ('t-admin', '', 'claude', ?, NULL, 'claude', ?)").run(root, adminLog);
const ws = (id = "ws-1") => db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Parameters<typeof chatProjectDirs>[0];

test("chatProjectDirs: only this chat's own writes and session edits, folders that exist, newest first", async () => {
  _resetProjectFocusCache();
  assert.deepEqual(await chatProjectDirs(ws(), "t-admin"), ["projects/post", "projects/launch", "projects/old"]);
  // Another chat's work in the same workspace never shows up here, and vice versa.
  assert.deepEqual(await chatProjectDirs(ws(), "t-other"), ["projects/other-chat"]);
  assert.deepEqual(await chatProjectDirs(ws(), "t-member"), []);
  db.prepare("UPDATE workspaces SET meta = ? WHERE id = 'ws-1'").run(JSON.stringify({ projectFolders: [] }));
  _resetProjectFocusCache();
  assert.deepEqual(await chatProjectDirs(ws(), "t-admin"), []);
  db.prepare("UPDATE workspaces SET meta = '{}' WHERE id = 'ws-1'").run();
  _resetProjectFocusCache();
});

test("chatProjectDirs on a runAs workspace checks folders through the file helper", async () => {
  mkdirSync(join(isolated, "projects", "brief"), { recursive: true });
  createThread({ id: "t-iso", userId: 2, workspaceId: "ws-iso" });
  const isoLog = join(tmp, "claude-iso", "p", "33333333-3333-4333-8333-333333333333.jsonl");
  mkdirSync(join(tmp, "claude-iso", "p"), { recursive: true });
  writeFileSync(isoLog, claudeLine(join(isolated, "projects/brief/outline.md"), "2026-12-02T10:00:00Z") + claudeLine(join(isolated, "projects/never-made/x.md"), "2026-12-02T10:01:00Z"));
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, herdr_server, transcript_source, transcript_path) VALUES ('t-iso', '', 'claude', ?, 'iso', 'claude', ?)").run(isolated, isoLog);
  writeFileSync(process.env.FAKE_SUDO_LOG!, "");
  assert.deepEqual(await chatProjectDirs(ws("ws-iso"), "t-iso"), ["projects/brief"]);
  const calls = readFileSync(process.env.FAKE_SUDO_LOG!, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
  assert.ok(calls.some((a) => a[2] === "iso" && a.includes("list") && a.includes("projects")), JSON.stringify(calls));
});

test("runAs folder-check failures are logged without breaking project focus", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  chmodSync(join(tmp, "etc"), 0o777);
  _resetProjectFocusCache();
  try {
    assert.deepEqual(await chatProjectDirs(ws("ws-iso"), "t-iso"), []);
    assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("[project-focus] ws-iso folder check failed")));
  } finally {
    chmodSync(join(tmp, "etc"), 0o755);
    warn.mock.restore();
    _resetProjectFocusCache();
  }
});

test("project focus shares a promise for five seconds, then checks folders again", async () => {
  _resetProjectFocusCache();
  const first = chatProjectDirs(ws("ws-iso"), "t-iso", 1000);
  assert.equal(chatProjectDirs(ws("ws-iso"), "t-iso", 5999), first);
  assert.deepEqual(await first, ["projects/brief"]);
  rmSync(join(isolated, "projects/brief"), { recursive: true });
  assert.deepEqual(await chatProjectDirs(ws("ws-iso"), "t-iso", 6000), []);
  _resetProjectFocusCache();
});

test("a deleted runAs project root is a normal missing folder, without warnings", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  rmSync(join(isolated, "projects"), { recursive: true });
  _resetProjectFocusCache();
  assert.deepEqual(await chatProjectDirs(ws("ws-iso"), "t-iso"), []);
  assert.equal(warn.mock.calls.length, 0);
});

const adminKey = generateApiKey(1, "cli").rawKey;
const memberKey = generateApiKey(2, "cli").rawKey;
const req = (url: string, key: string, init: { method?: string; body?: unknown } = {}) => new Request(`http://x${url}`, {
  method: init.method ?? "GET",
  headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
  body: init.body === undefined ? undefined : JSON.stringify(init.body),
});
const params = <T,>(p: T) => ({ params: Promise.resolve(p) });

test("?only=projects: admins get the folders; a member who can't browse the workspace's files gets none", async () => {
  _resetProjectFocusCache();
  const admin = await (await changesRoute.GET(req("/api/threads/t-admin/workspace-changes?only=projects", adminKey), params({ id: "t-admin" }))).json();
  assert.deepEqual(admin.projects, ["projects/post", "projects/launch", "projects/old"]);
  const member = await (await changesRoute.GET(req("/api/threads/t-member/workspace-changes?only=projects", memberKey), params({ id: "t-member" }))).json();
  assert.deepEqual(member, { projects: [] });
});

test("?only=projects returns no folders when the feature or its parent is disabled", async () => {
  const enabled = process.env.STRANGER_AGENTS_FEATURES;
  try {
    for (const flags of ["sessions,workspace.views,-workspace.project_focus", "sessions,-workspace.views,workspace.project_focus"]) {
      process.env.STRANGER_AGENTS_FEATURES = flags;
      const res = await changesRoute.GET(req("/api/threads/t-admin/workspace-changes?only=projects", adminKey), params({ id: "t-admin" }));
      assert.deepEqual(await res.json(), { projects: [] });
    }
  } finally {
    process.env.STRANGER_AGENTS_FEATURES = enabled;
  }
});

test("PATCH projectFolders: admins set and clear it; bad folders are refused", async () => {
  const ok = await wsRoute.PATCH(req("/api/workspaces/ws-1", adminKey, { method: "PATCH", body: { projectFolders: ["jobs", "content/posts"] } }), params({ id: "ws-1" }));
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).projectFolders, ["jobs", "content/posts"]);
  for (const bad of [["../etc"], ["a\nb"]]) {
    const res = await wsRoute.PATCH(req("/api/workspaces/ws-1", adminKey, { method: "PATCH", body: { projectFolders: bad } }), params({ id: "ws-1" }));
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  assert.equal((await wsRoute.PATCH(req("/api/workspaces/ws-1", memberKey, { method: "PATCH", body: { projectFolders: [] } }), params({ id: "ws-1" }))).status, 403);
  const cleared = await wsRoute.PATCH(req("/api/workspaces/ws-1", adminKey, { method: "PATCH", body: { projectFolders: null } }), params({ id: "ws-1" }));
  assert.deepEqual((await cleared.json()).projectFolders, ["projects"]);
});
