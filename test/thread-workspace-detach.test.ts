// Non-admins can switch an empty, pre-session chat back to Limited Chat (`workspaceId: null`)
// or bind to an allowed workspace, while chats with messages or sessions stay locked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prevCwd = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "thread-detach-"));
mkdirSync(join(dataDir, "config"), { recursive: true });
writeFileSync(join(dataDir, "config", "sessions.json"), JSON.stringify({
  harnesses: [{ id: "claude-team", label: "Claude Code", kind: "claude", models: [], args: [] }],
  servers: {
    mkt: { socket: join(dataDir, "mkt.sock"), defaultCwd: join(dataDir, "mkt"), runAs: "acme-marketing", fileHelper: "/bin/true" },
  },
}));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_FEATURES = "sessions";
register("../scripts/test-ts-loader.mjs", import.meta.url);
process.chdir(dataDir);

const { getDb, createThread, getThread } = await import("../lib/db" + ".ts");
const { generateApiKey } = await import("../lib/api-auth" + ".ts");
const threadRoute = await import("../app/api/threads/[id]/route" + ".ts");

after(() => {
  process.chdir(prevCwd);
  rmSync(dataDir, { recursive: true, force: true });
});

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (1, 'admin@example.com', 'Admin', 'admin', 'team')").run();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (2, 'member@example.com', 'Member', 'member', 'team')").run();
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES ('ws-mkt', 'Acme Marketing', 'linked', '/tmp/mkt', 'botley', 'ready', ?, 1)")
  .run(JSON.stringify({ sessions: { harnesses: [{ id: "claude-team" }], default: "claude-team", server: "mkt", users: [2] } }));

const adminKey = generateApiKey(1, "cli").rawKey;
const memberKey = generateApiKey(2, "cli").rawKey;

const patchThread = (id: string, key: string, body: unknown) =>
  threadRoute.PATCH(
    new Request(`http://example.com/api/threads/${id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );

test("non-admin can detach an empty pre-session thread back to Limited Chat (workspaceId: null)", async () => {
  createThread({ id: "t-empty", userId: 2, workspaceId: "ws-mkt" });
  const res = await patchThread("t-empty", memberKey, { workspaceId: null });
  assert.equal(res.status, 200);
  assert.equal(getThread("t-empty")?.workspace_id ?? null, null);
});

test("non-admin sending workspaceId: null on an already unbound chat returns 200 and changes nothing", async () => {
  createThread({ id: "t-already-null", userId: 2, workspaceId: null });
  db.prepare("UPDATE threads SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = 't-already-null'").run();
  const res = await patchThread("t-already-null", memberKey, { workspaceId: null });
  assert.equal(res.status, 200);
  const row = getThread("t-already-null");
  assert.equal(row?.workspace_id ?? null, null);
  assert.equal(row?.updated_at, "2026-01-01T00:00:00.000Z");
});

test("non-admin can bind an empty chat to an allowed workspace through nonAdminMayUseWorkspace", async () => {
  createThread({ id: "t-bind", userId: 2, workspaceId: null });
  const res = await patchThread("t-bind", memberKey, { workspaceId: "ws-mkt" });
  assert.equal(res.status, 200);
  assert.equal(getThread("t-bind")?.workspace_id, "ws-mkt");
});

test("non-admin cannot detach a thread that already has messages", async () => {
  createThread({ id: "t-msg", userId: 2, workspaceId: "ws-mkt" });
  db.prepare("INSERT INTO messages (id, thread_id, role, parts) VALUES ('m-1', 't-msg', 'user', '[{\"type\":\"text\",\"text\":\"hi\"}]')").run();
  const res = await patchThread("t-msg", memberKey, { workspaceId: null });
  assert.equal(res.status, 403);
  assert.equal(getThread("t-msg")?.workspace_id, "ws-mkt");
});

test("non-admin cannot detach a thread that already has an agent_sessions row", async () => {
  createThread({ id: "t-sess", userId: 2, workspaceId: "ws-mkt" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, client_id) VALUES ('t-sess', 'pane-1', 'claude-team', '/tmp/mkt', 'c-1')").run();
  const res = await patchThread("t-sess", memberKey, { workspaceId: null });
  assert.equal(res.status, 403);
  assert.equal(getThread("t-sess")?.workspace_id, "ws-mkt");
});

test("admin can still detach a thread regardless of messages or sessions", async () => {
  createThread({ id: "t-admin", userId: 1, workspaceId: "ws-mkt" });
  db.prepare("INSERT INTO messages (id, thread_id, role, parts) VALUES ('m-2', 't-admin', 'user', '[{\"type\":\"text\",\"text\":\"hi\"}]')").run();
  const res = await patchThread("t-admin", adminKey, { workspaceId: null });
  assert.equal(res.status, 200);
  assert.equal(getThread("t-admin")?.workspace_id ?? null, null);
});
