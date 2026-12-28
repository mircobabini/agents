// POST /api/sessions/adopt: input checks on the untrusted pane/terminal/server ids and the
// admin + `sessions:adopt` scope gate, against a fake herdr (test/fixtures/fake-herdr.mjs).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "adopt-route-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude-projects");
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.FAKE_HERDR_STATE = join(tmp, "herdr.json");
process.env.FAKE_HERDR_LOG = join(tmp, "herdr.log");
process.env.STRANGER_AGENTS_FEATURES = "sessions";
process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
register("../scripts/test-ts-loader.mjs", import.meta.url);
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({ harnesses: [
  { id: "claude", label: "Claude Code", kind: "claude", default: "acme-big", models: [{ id: "acme-big", label: "Big" }], args: ["--model", "{model}"] },
  { id: "shell", label: "Shell", kind: null, models: [] },
] }));
process.chdir(tmp);

const { getDb, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const { setFeatureOverride } = await import("../lib/features" + ".ts");
const adoptRoute = await import("../app/api/sessions/adopt/route" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const root = join(tmp, "proj");
mkdirSync(root, { recursive: true });
const db = getDb();
const ADMIN = 1, MEMBER = 2, SCOPED = 3, NOBODY = 99;
db.prepare("INSERT INTO users (id, email, role) VALUES (1, 'admin@example.com', 'admin'), (2, 'member@example.com', 'member')").run();
const key = (id: string, userId: number, scopes?: string[]) =>
  insertApiKey({ id, userId, name: "t", keyHash: hashApiKey(`fg_${id}`), keyPrefix: "fg_", scopes });
key("admin", ADMIN);
key("member", MEMBER);
key("scoped", ADMIN, ["sessions:adopt"]);
key("jobsonly", ADMIN, ["jobs"]);
const tokenFor: Record<number, string> = { [ADMIN]: "fg_admin", [MEMBER]: "fg_member", [SCOPED]: "fg_scoped", [NOBODY]: "fg_nope" };
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES ('ws-a', 'Acme', 'linked', ?, 'botley', 'ready', ?, 1)")
  .run(root, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }] } }));

const pane = (n: number) => ({
  pane_id: `w1:p${n}`, workspace_id: "w1", tab_id: `w1:t${n}`, agent: "claude", agent_status: "done", cwd: root, terminal_id: `term_${n}`, terminal_title: "Fix the widget", revision: 1,
});
const calls = () => readFileSync(process.env.FAKE_HERDR_LOG!, "utf8").trim().split("\n").filter(Boolean);
const adopt = (who: number | string, body: unknown) => adoptRoute.POST(new Request("http://x/api/sessions/adopt", {
  method: "POST",
  headers: { authorization: `Bearer ${typeof who === "string" ? who : tokenFor[who]}`, "content-type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
}));

beforeEach(() => {
  db.prepare("DELETE FROM agent_sessions").run();
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify({
    seq: 100, workspaces: [{ workspace_id: "w1", label: "phone", number: 1 }],
    tabs: [1, 2].map((n) => ({ tab_id: `w1:t${n}`, label: "Claude Code", workspace_id: "w1" })), panes: [pane(1), pane(2)],
  }));
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
  setFeatureOverride("sessions", true, "test");
});

test("malformed ids and bodies are rejected with 400 before herdr is ever called", async () => {
  const cases: Array<[unknown, string]> = [
    ["{not json", "Invalid JSON"],
    [{}, "paneId or terminalId is required"],
    [{ paneId: "   ", terminalId: "" }, "paneId or terminalId is required"],
    [{ paneId: 42 }, "paneId or terminalId is required"],
    [{ paneId: "w1:p1; rm -rf /" }, "Invalid paneId"],
    [{ paneId: "w1/../p1" }, "Invalid paneId"],
    [{ paneId: "p".repeat(65) }, "Invalid paneId"],
    [{ terminalId: "term:1" }, "Invalid terminalId"],
    [{ terminalId: "t".repeat(81) }, "Invalid terminalId"],
    [{ paneId: "w1:p1", server: "botley/../x" }, "Invalid server"],
    [{ paneId: "w1:p1", server: "s".repeat(41) }, "Invalid server"],
  ];
  for (const [body, error] of cases) {
    const res = await adopt(ADMIN, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).error, error, JSON.stringify(body));
  }
  assert.deepEqual(calls(), []);
});

test("ids at the length limits pass the format checks and reach the service", async () => {
  for (const body of [{ paneId: "p".repeat(64) }, { terminalId: "t".repeat(80) }, { paneId: "w1:p1", server: "s".repeat(40) }]) {
    const { error } = await (await adopt(ADMIN, body)).json();
    assert.doesNotMatch(String(error), /^Invalid (paneId|terminalId|server)$|is required/, JSON.stringify(body));
  }
});

test("an unknown workspaceId is a 404 and nothing is adopted", async () => {
  const res = await adopt(ADMIN, { paneId: "w1:p1", workspaceId: "ws-missing" });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, "Workspace not found");
  assert.deepEqual(calls(), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_sessions").get().n, 0);
});

test("only admins may adopt: members get 403, unknown keys 401, and the route is hidden when sessions is off", async () => {
  assert.equal((await adopt(MEMBER, { paneId: "w1:p1" })).status, 403);
  assert.equal((await adopt(NOBODY, { paneId: "w1:p1" })).status, 401);
  assert.equal((await adopt("fg_jobsonly", { paneId: "w1:p1" })).status, 401, "a key scoped to something else can't adopt");
  setFeatureOverride("sessions", false, "test");
  assert.equal((await adopt(ADMIN, { paneId: "w1:p1" })).status, 404);
  assert.deepEqual(calls(), []);
});

test("an admin key scoped to sessions:adopt adopts: 201 the first time, 200 on a repeat", async () => {
  const first = await adopt(SCOPED, { paneId: " w1:p1 ", title: "  Widget fix  " });
  assert.equal(first.status, 201);
  const s = await first.json();
  assert.equal(s.adopted, true);
  assert.equal(s.workspace_id, "ws-a");
  assert.equal(s.terminal_id, "term_1");

  const again = await adopt(ADMIN, { terminalId: "term_1" });
  assert.equal(again.status, 200);
  const s2 = await again.json();
  assert.equal(s2.adopted, false);
  assert.equal(s2.thread_id, s.thread_id);
});

test("move defaults to true; only an explicit false keeps the pane in place", async () => {
  const kept = await (await adopt(ADMIN, { paneId: "w1:p1", move: false, workspaceId: "ws-a" })).json();
  assert.equal(kept.pane_id, "w1:p1");
  assert.equal(kept.herdr_workspace_id, null);

  const moved = await (await adopt(ADMIN, { paneId: "w1:p2", move: "false" })).json();
  assert.notEqual(moved.pane_id, "w1:p2", "a non-boolean move still moves");
  assert.ok(moved.herdr_workspace_id);
});

test("service refusals come back with their code and status", async () => {
  const res = await adopt(ADMIN, { paneId: "w1:p1", model: "acme-huge" });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "model_not_allowed");
  const missing = await adopt(ADMIN, { paneId: "w9:p9" });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "pane_gone");
});
