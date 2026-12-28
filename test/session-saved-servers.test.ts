// The resume picker on a workspace whose sessions run on a non-default herdr server, against a fake herdr per socket.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as SavedModule from "../lib/sessions/saved";

const tmp = mkdtempSync(join(tmpdir(), "saved-servers-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
const rootsA = join(tmp, "claude-default");
const rootsB = join(tmp, "claude-botley");
process.env.CLAUDE_PROJECTS_DIR = rootsA;
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.FAKE_HERDR_BY_SOCKET = "1";
const sockA = join(tmp, "default.sock");
const sockB = join(tmp, "botley.sock");
process.env.HERDR_SOCKET = sockA;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const proj = join(tmp, "proj");
mkdirSync(proj, { recursive: true });
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [{ id: "claude", label: "Claude Code", kind: "claude", models: [] }],
  servers: { botley: { socket: sockB, claudeProjectsDir: rootsB, defaultCwd: proj } },
}));
process.chdir(tmp);

const saved: typeof SavedModule = await import("../lib/sessions/saved" + ".ts");
const { getDb, createThread } = await import("../lib/db" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'a@example.com', 'admin')").run();
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES ('ws-b', 'Botley Claude', 'linked', ?, 'botley', 'ready', ?, 1)")
  .run(proj, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }], server: "botley" } }));
const ws = db.prepare("SELECT * FROM workspaces WHERE id = 'ws-b'").get() as Parameters<typeof saved.listSavedSessions>[0]["workspace"];

const U = (n: number) => `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`;
const slug = proj.replace(/[^a-zA-Z0-9]/g, "-");
function claudeLog(root: string, id: string, prompt: string) {
  mkdirSync(join(root, slug), { recursive: true });
  const path = join(root, slug, `${id}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-11-01T00:00:00Z", cwd: proj, message: { role: "user", content: prompt } })}\n`);
  return path;
}
const onB = claudeLog(rootsB, U(1), "fix the botley widget");
claudeLog(rootsA, U(2), "a default-server session in the same folder");

type Pane = Record<string, unknown>;
function serverState(sock: string, panes: Pane[]) {
  writeFileSync(`${sock}.json`, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs: panes.map((p) => ({ tab_id: p.tab_id, label: "Claude Code", workspace_id: "w1" })), panes }));
  writeFileSync(`${sock}.log`, "");
}
const calls = (sock: string) => readFileSync(`${sock}.log`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const pane = (id: string, over: Pane = {}): Pane => ({ pane_id: id, workspace_id: "w1", tab_id: id.replace(":p", ":t"), agent: "claude", agent_status: "idle", cwd: proj, terminal_id: `term_${id}`, revision: 1, ...over });

beforeEach(() => {
  db.prepare("DELETE FROM agent_sessions").run();
  serverState(sockA, []);
  serverState(sockB, []);
});

test("listing reads the workspace server's roots and checks that server's panes", async () => {
  const { sessions } = await saved.listSavedSessions({ userId: 1, workspace: ws });
  assert.deepEqual(sessions.map((s) => [s.id, s.path]), [[U(1), onB]], "only the botley server's Claude logs");
  // The same session id running on the default server doesn't make botley's live; on botley it does.
  serverState(sockA, [pane("w1:p1", { agent_session: { agent: "claude", kind: "id", value: U(1) } })]);
  assert.equal((await saved.listSavedSessions({ userId: 1, workspace: ws })).sessions[0].live, false);
  serverState(sockB, [pane("w1:p1", { agent_session: { agent: "claude", kind: "id", value: U(1) } })]);
  const row = (await saved.listSavedSessions({ userId: 1, workspace: ws })).sessions[0];
  assert.deepEqual([row.live, row.live_in], [true, "terminal"]);
  await assert.rejects(() => saved.openSavedSession({ userId: 1, isAdmin: false, workspace: ws, harness: "claude", id: U(1) }), (e: { code?: string }) => e.code === "session_live");
  await assert.rejects(() => saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: U(2) }), (e: { code?: string }) => e.code === "not_found", "the default server's log isn't this workspace's");
});

test("an unknown session launches on the workspace's server with --resume", async () => {
  const res = await saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: U(1), clientId: "s1" });
  assert.equal(res.action, "started");
  assert.equal("harness" in res ? res.harness : undefined, "claude");
  assert.ok(res.threadId);
  const start = calls(sockB).find((c) => c[0] === "agent" && c[1] === "start");
  assert.ok(start, "launched on botley");
  assert.deepEqual(start!.slice(start!.indexOf("--resume"), start!.indexOf("--resume") + 2), ["--resume", U(1)]);
  assert.ok(!calls(sockA).some((c) => c[0] === "tab" || c[0] === "agent"), "nothing on the default server");
});

test("/resume from a live Claude chat goes to its pane on the workspace's server", async () => {
  const from = createThread({ userId: 1, workspaceId: "ws-b" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, terminal_id, herdr_server, workspace_id) VALUES (?, 'w1:p6', 'claude', ?, 'term_6', 'botley', 'ws-b')").run(from.id, proj);
  serverState(sockB, [pane("w1:p6", { terminal_id: "term_6" })]);
  serverState(sockA, [pane("w1:p6", { terminal_id: "term_6" })]);
  const r = await saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: U(1), fromThreadId: from.id });
  assert.deepEqual(r, { action: "switched", threadId: from.id });
  assert.ok(calls(sockB).some((c) => c.includes(`/resume ${U(1)}`)), "typed into botley's pane");
  assert.ok(!calls(sockA).some((c) => c.includes(`/resume ${U(1)}`)), "not into the default server's pane with the same id");
});
