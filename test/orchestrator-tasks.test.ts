// Orchestrator v2 task ledger: schema migration, projection ≡ event replay, append-only ledger
// tables, task tree, decision taskId/rationale, wrap-up and rollover cascades, and route auth.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import Database from "better-sqlite3";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as SchemaModule from "../lib/orchestrator/schema";
import type * as StoreModule from "../lib/orchestrator/store";
import type * as TasksModule from "../lib/orchestrator/tasks";
import type * as RolloverModule from "../lib/orchestrator/rollover";
import type * as WrapUpModule from "../lib/orchestrator/wrap-up";

const dataDir = mkdtempSync(join(tmpdir(), "orchestrator-tasks-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-orchestrator-tasks-0123456789";
process.env.STRANGER_AGENTS_FEATURES = "orchestrator";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { ensureOrchestratorSchema }: typeof SchemaModule = await import("../lib/orchestrator/schema" + ".ts");
const store: typeof StoreModule = await import("../lib/orchestrator/store" + ".ts");
const tasks: typeof TasksModule = await import("../lib/orchestrator/tasks" + ".ts");
const { carryOrchestrationOnSplit }: typeof RolloverModule = await import("../lib/orchestrator/rollover" + ".ts");
const { wrapUpManagedWorkers }: typeof WrapUpModule = await import("../lib/orchestrator/wrap-up" + ".ts");

const tasksRoute = await import("../app/api/orchestrator/tasks/route" + ".ts");
const taskRoute = await import("../app/api/orchestrator/tasks/[id]/route" + ".ts");
const objectivesRoute = await import("../app/api/orchestrator/objectives/route" + ".ts");
const artifactsRoute = await import("../app/api/orchestrator/artifacts/route" + ".ts");
const decisionsRoute = await import("../app/api/orchestrator/decisions/route" + ".ts");
const resolveRoute = await import("../app/api/orchestrator/decisions/[id]/resolve/route" + ".ts");
const sessionsRoute = await import("../app/api/sessions/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(1, "owner@example.com", "Owner", "admin", "team");
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(2, "other@example.com", "Other", "member", "team");
for (const id of ["t-lead", "t-w1", "t-w2", "t-sub", "t-lead-2", "t-w1-next", "t-auth", "t-del"]) createThread({ id, userId: 1, title: id });
createThread({ id: "t-other", userId: 2, title: "Not mine" });

const ownerKey = generateApiKey(1, "cli").rawKey;
const readKey = generateApiKey(1, "phone", ["inbox:read"]).rawKey;
const rwKey = generateApiKey(1, "phone", ["inbox:read", "inbox:write"]).rawKey;
const workerKey = generateApiKey(1, "worker", ["jobs:worker"]).rawKey;
const otherKey = generateApiKey(2, "cli").rawKey;

const req = (path: string, key: string, init: { method?: string; body?: unknown } = {}) =>
  new Request(`http://example.com${path}`, {
    method: init.method ?? "GET",
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    headers: { ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), Authorization: `Bearer ${key}` },
  });
const idParams = (id: string) => ({ params: Promise.resolve({ id }) });

function must<R extends { ok: boolean }>(r: R): Extract<R, { ok: true }> {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r as Extract<R, { ok: true }>;
}
const mkTask = (input: Partial<TasksModule.CreateTaskInput> & { title: string }) =>
  must(tasks.createTask({ orchestratorThreadId: "t-lead", model: "claude-opus-5-5", effort: "medium", ...input })).task;

function assertReplayMatches(threadIds: string[]) {
  const ids = (db.prepare(`SELECT id FROM orchestrator_tasks WHERE orchestrator_thread_id IN (${threadIds.map(() => "?").join(",")})`).all(...threadIds) as Array<{ id: string }>).map((r) => r.id);
  assert.ok(ids.length > 0);
  for (const id of ids) {
    assert.deepEqual(tasks.replayTaskEvents(id, tasks.listTaskEvents(id)), tasks.getTask(id), `replay of ${id}`);
  }
}

test("schema: idempotent migration of a #430-era database keeps its decisions and adds the ledger", () => {
  const old = new Database(":memory:");
  old.pragma("foreign_keys = ON");
  old.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, user_id INTEGER, title TEXT);
    CREATE TABLE thread_marks (user_id INTEGER, thread_id TEXT, pinned_at TEXT, PRIMARY KEY (user_id, thread_id));
  `);
  // Build today's schema, then strip PR 1's objects: what's left is the #430-era shape.
  ensureOrchestratorSchema(old);
  old.exec(`
    DROP TRIGGER orch_objectives_append_only; DROP TRIGGER orch_task_events_append_only; DROP TRIGGER orch_artifacts_append_only;
    DROP TABLE orchestrator_artifacts; DROP TABLE orchestrator_task_events; DROP TABLE orchestrator_objectives; DROP TABLE orchestrator_tasks;
    ALTER TABLE orchestrator_decisions DROP COLUMN task_id; ALTER TABLE orchestrator_decisions DROP COLUMN rationale;
  `);
  const cols = () => (old.prepare("PRAGMA table_info(orchestrator_decisions)").all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(!cols().includes("task_id") && !cols().includes("rationale"));
  old.prepare("INSERT INTO threads (id, user_id, title) VALUES ('t', 1, 'Lead')").run();
  old.prepare("INSERT INTO orchestrator_decisions (id, thread_id, user_id, seq, title, problem, options_json, status) VALUES ('dec_old', 't', 1, 1, 'Old card', 'p', '[]', 'resolved')").run();

  ensureOrchestratorSchema(old);
  ensureOrchestratorSchema(old);

  assert.ok(cols().includes("task_id") && cols().includes("rationale"));
  const tables = (old.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger')").all() as Array<{ name: string }>).map((r) => r.name);
  for (const t of ["orchestrator_objectives", "orchestrator_tasks", "orchestrator_task_events", "orchestrator_artifacts",
    "orch_objectives_append_only", "orch_task_events_append_only", "orch_artifacts_append_only"]) assert.ok(tables.includes(t), t);
  const row = old.prepare("SELECT title, status, task_id, rationale FROM orchestrator_decisions WHERE id = 'dec_old'").get();
  assert.deepEqual(row, { title: "Old card", status: "resolved", task_id: null, rationale: null });
  old.close();
});

test("tasks: create validates model/effort/parent/depth; the tree nests and orders blocked/failed, running, queued", () => {
  assert.equal((tasks.createTask({ orchestratorThreadId: "t-lead", title: "x", model: "", effort: "low" }) as { code: string }).code, "model_required");
  assert.equal((tasks.createTask({ orchestratorThreadId: "t-lead", title: "x", model: "sonnet", effort: "huge" as TasksModule.TaskEffort }) as { code: string }).code, "effort_required");
  assert.equal((tasks.createTask({ orchestratorThreadId: "t-lead", title: "x", model: "sonnet", effort: "low", workerThreadId: "t-other" }) as { code: string }).code, "worker_not_found");

  const lead = mkTask({ title: "Lead plan", seat: "lead", model: "claude-fable-5-2", effort: "low" });
  assert.equal(lead.depth, 0);
  const mid = mkTask({ title: "Implement ledger", workerThreadId: "t-w1", parentId: lead.id });
  assert.equal(mid.depth, 1);
  assert.equal(mid.seat, "worker");
  const vol = mkTask({ title: "Read callers", parentId: mid.id, model: "haiku", effort: "low" });
  assert.equal(vol.depth, 2);
  assert.equal(vol.seat, "volume");
  const tooDeep = tasks.createTask({ orchestratorThreadId: "t-lead", title: "deeper", parentId: vol.id, model: "haiku", effort: "low" });
  assert.equal(!tooDeep.ok && tooDeep.code, "too_deep");
  assert.equal(!tooDeep.ok && tooDeep.status, 409);
  const foreign = tasks.createTask({ orchestratorThreadId: "t-lead-2", title: "x", parentId: mid.id, model: "haiku", effort: "low" });
  assert.equal(!foreign.ok && foreign.code, "parent_not_found");

  mkTask({ title: "Docs", workerThreadId: "t-w2" });
  const blocked = mkTask({ title: "Waiting on access" });
  const running = mkTask({ title: "Running one" });
  must(tasks.applyTaskChange(blocked.id, { status: "blocked", note: "needs a token" }));
  must(tasks.applyTaskChange(running.id, { status: "running" }));
  const finished = mkTask({ title: "Already done" });
  must(tasks.applyTaskChange(finished.id, { status: "done" }));

  const open = tasks.listTaskTree("t-lead");
  const roots = open.map((n) => n.title);
  assert.deepEqual(roots, ["Waiting on access", "Running one", "Docs", "Lead plan"]);
  assert.equal(open[0].lastNote, "needs a token");
  const leadNode = open.find((n) => n.id === lead.id)!;
  assert.deepEqual(leadNode.children.map((c) => c.id), [mid.id]);
  assert.deepEqual(leadNode.children[0].children.map((c) => c.id), [vol.id]);
  assert.ok(!JSON.stringify(open).includes(finished.id), "open tree drops done tasks");
  assert.ok(JSON.stringify(tasks.listTaskTree("t-lead", { status: "all" })).includes(finished.id));
  // Failed stays in the open tree (the lead acts on it), ranked right after blocked; a later note-less change keeps the last note.
  const failedTask = mkTask({ title: "Failed one" });
  must(tasks.applyTaskChange(failedTask.id, { status: "failed", note: "tests red" }));
  must(tasks.applyTaskChange(failedTask.id, { pinned: true }));
  const reopened = tasks.listTaskTree("t-lead");
  assert.deepEqual(reopened.slice(0, 3).map((n) => n.title), ["Waiting on access", "Failed one", "Running one"]);
  assert.equal(reopened[1].lastNote, "tests red");
});

test("tasks: every projection write appends events; replaying the events rebuilds the row exactly", () => {
  const t = mkTask({ title: "Escalation path", note: "first try" });
  const noop = must(tasks.applyTaskChange(t.id, { status: "queued", model: t.model, effort: t.effort }));
  assert.equal(noop.changed, false);
  assert.equal(tasks.listTaskEvents(t.id).length, 1);

  must(tasks.applyTaskChange(t.id, { status: "running", note: "started" }));
  must(tasks.applyTaskChange(t.id, { effort: "high", note: "shallow read" }));
  must(tasks.applyTaskChange(t.id, { model: "claude-fable-5-2", effort: "low", pinned: true, status: "verifying", note: "human pin" }));
  const events = tasks.listTaskEvents(t.id);
  assert.deepEqual(events.map((e) => [e.seq, e.kind, e.fromValue, e.toValue]), [
    [1, "created", null, events[0].toValue],
    [2, "status", "queued", "running"],
    [3, "escalate", "claude-opus-5-5·medium", "claude-opus-5-5·high"],
    [4, "status", "running", "verifying"],
    [5, "escalate", "claude-opus-5-5·high", "claude-fable-5-2·low"],
    [6, "pin", "0", "1"],
  ]);
  const cur = tasks.getTask(t.id)!;
  assert.equal(cur.pinned, true);
  assert.equal(cur.updatedAt, events[5].createdAt, "row and its events share one stamp");
  assertReplayMatches(["t-lead"]);
});

test("append-only: ledger tables refuse UPDATE, and no code path updates or deletes them", () => {
  const t = mkTask({ title: "Append-only probe" });
  const obj = must(tasks.createObjective({ orchestratorThreadId: "t-lead", userId: 1, text: "Probe", source: "user" })).objective;
  const art = must(tasks.createArtifact({ orchestratorThreadId: "t-lead", taskId: t.id, path: "probe.txt", kind: "file" })).artifact;
  assert.throws(() => db.prepare("UPDATE orchestrator_task_events SET note = 'x' WHERE task_id = ?").run(t.id), /append-only/);
  assert.throws(() => db.prepare("UPDATE orchestrator_objectives SET text = 'x' WHERE id = ?").run(obj.id), /append-only/);
  assert.throws(() => db.prepare("UPDATE orchestrator_artifacts SET path = 'x' WHERE id = ?").run(art.id), /append-only/);

  // Source scan: nothing UPDATEs or DELETEs ledger tables, and only tasks.ts writes the projection.
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx|mjs)$/.test(name)) files.push(p);
    }
  };
  walk(join(process.cwd(), "lib"));
  walk(join(process.cwd(), "app"));
  const ledgerWrite = /\b(UPDATE(\s+OR\s+\w+)?|DELETE\s+FROM)\s+orchestrator_(objectives|task_events|artifacts)\b/i;
  const projectionWrite = /\bUPDATE(\s+OR\s+\w+)?\s+orchestrator_tasks\b/i;
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    const rel = relative(process.cwd(), f);
    assert.doesNotMatch(src, ledgerWrite, `${rel} writes a ledger table in place`);
    if (rel !== join("lib", "orchestrator", "tasks.ts")) assert.doesNotMatch(src, projectionWrite, `${rel} writes orchestrator_tasks outside tasks.ts`);
  }
});

test("append-only tables still let a thread be deleted (cascades and SET NULL run)", () => {
  const t = must(tasks.createTask({ orchestratorThreadId: "t-del", title: "Doomed", model: "sonnet", effort: "low" })).task;
  const { decision } = store.createOrUpsertDecision({ threadId: "t-del", userId: 1, title: "Goal?", problem: "p", options: [{ label: "A" }], taskId: t.id });
  must(tasks.createObjective({ orchestratorThreadId: "t-del", userId: 1, text: "One", source: "user" }));
  must(tasks.createObjective({ orchestratorThreadId: "t-del", userId: 1, text: "Two", source: "decision", decisionId: decision.id }));
  must(tasks.createArtifact({ orchestratorThreadId: "t-del", taskId: t.id, path: "pr/1", kind: "pr" }));
  db.prepare("DELETE FROM orchestrator_tasks WHERE id = ?").run(t.id);
  assert.equal((db.prepare("SELECT task_id FROM orchestrator_artifacts WHERE path = 'pr/1'").get() as { task_id: string | null }).task_id, null);
  db.prepare("DELETE FROM threads WHERE id = 't-del'").run();
  for (const table of ["orchestrator_objectives", "orchestrator_artifacts", "orchestrator_tasks"]) {
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE orchestrator_thread_id = 't-del'`).get() as { n: number }).n, 0, table);
  }
});

test("objectives: append-only history, the newest supersedes the current one, decisionId must be on the thread", () => {
  const a = must(tasks.createObjective({ orchestratorThreadId: "t-lead-2", userId: 1, text: "  Ship the   ledger ", source: "user" })).objective;
  assert.equal(a.text, "Ship the ledger");
  assert.equal(a.seq, 1);
  assert.equal(a.supersedesId, null);
  const b = must(tasks.createObjective({ orchestratorThreadId: "t-lead-2", userId: 1, text: "Ship ledger + digest", source: "orchestrator" })).objective;
  assert.equal(b.seq, 2);
  assert.equal(b.supersedesId, a.id);
  assert.equal(tasks.currentObjective("t-lead-2")!.id, b.id);
  assert.deepEqual(tasks.listObjectives("t-lead-2").map((o) => o.text), ["Ship the ledger", "Ship ledger + digest"]);
  const bad = tasks.createObjective({ orchestratorThreadId: "t-lead-2", userId: 1, text: "x", source: "decision", decisionId: "dec_nope" });
  assert.equal(!bad.ok && bad.code, "decision_not_found");
  assert.equal((tasks.createObjective({ orchestratorThreadId: "t-lead-2", userId: 1, text: "x".repeat(900), source: "user" }) as { objective: TasksModule.Objective }).objective.text.length, 500);
});

test("artifacts: dedupe by path per thread, taskId must be on the thread, newest first", () => {
  const t = mkTask({ title: "Artifact owner" });
  const first = must(tasks.createArtifact({ orchestratorThreadId: "t-lead", taskId: t.id, path: "https://github.com/acme/app/pull/7", kind: "pr" }));
  assert.equal(first.created, true);
  const again = must(tasks.createArtifact({ orchestratorThreadId: "t-lead", path: "https://github.com/acme/app/pull/7", kind: "pr" }));
  assert.equal(again.created, false);
  assert.equal(again.artifact.id, first.artifact.id);
  must(tasks.createArtifact({ orchestratorThreadId: "t-lead", taskId: t.id, path: "abc1234", kind: "commit" }));
  assert.deepEqual(tasks.listArtifacts("t-lead", { taskId: t.id }).map((a) => a.path), ["abc1234", "https://github.com/acme/app/pull/7"]);
  const wrong = tasks.createArtifact({ orchestratorThreadId: "t-lead-2", taskId: t.id, path: "x", kind: "note" });
  assert.equal(!wrong.ok && wrong.code, "task_not_found");
  assert.equal((tasks.createArtifact({ orchestratorThreadId: "t-lead", path: "x", kind: "blob" as TasksModule.ArtifactKind }) as { code: string }).code, "invalid_kind");
});

test("decisions: taskId on create (validated per thread), rationale written at resolve and cleared on reopen", async () => {
  const t = mkTask({ title: "Card subject" });
  const created = await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, { method: "POST", body: {
    threadId: "t-lead", title: "Retry at Fable?", options: ["Yes", "No"], recommendedIndex: 0, taskId: t.id,
  } }));
  assert.equal(created.status, 201);
  const { decision } = (await created.json()) as { decision: StoreModule.OrchestratorDecision };
  assert.equal(decision.taskId, t.id);
  assert.equal(decision.rationale, null);

  const foreign = await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, { method: "POST", body: {
    threadId: "t-lead-2", title: "Wrong tree", options: ["Yes"], taskId: t.id,
  } }));
  assert.equal(foreign.status, 400);
  // The store drops a task from another thread rather than linking it.
  assert.equal(store.createOrUpsertDecision({ threadId: "t-lead-2", userId: 1, title: "x", problem: "x", options: [{ label: "A" }], taskId: t.id }).decision.taskId, null);

  const res = await resolveRoute.POST(req(`/api/orchestrator/decisions/${decision.id}/resolve`, rwKey, { method: "POST", body: {
    chosenIndex: 0, notifyThread: false, rationale: "  Relaunched at fable·low\nbecause attempt 2 failed on judgment ",
  } }), idParams(decision.id));
  assert.equal(res.status, 200);
  const resolved = ((await res.json()) as { decision: StoreModule.OrchestratorDecision }).decision;
  assert.equal(resolved.rationale, "Relaunched at fable·low because attempt 2 failed on judgment");
  assert.equal(store.listDecisions({ threadId: "t-lead", userId: 1, status: "all" }).find((d) => d.id === decision.id)!.taskId, t.id);

  const reopened = store.mutateDecision({ id: decision.id, userId: 1, action: "reopen" });
  assert.ok(reopened.ok);
  assert.equal(store.getDecision(decision.id)!.rationale, null, "a withdrawn resolution takes its rationale with it");
});

test("wrap-up: a wrapped worker's non-terminal tasks are cancelled (events recorded), terminal ones stay", async () => {
  store.linkWorker("t-lead", "t-w2", 1, "docs");
  const open = mkTask({ title: "Open on w2", workerThreadId: "t-w2" });
  const running = mkTask({ title: "Running on w2", workerThreadId: "t-w2" });
  must(tasks.applyTaskChange(running.id, { status: "running" }));
  const done = mkTask({ title: "Done on w2", workerThreadId: "t-w2" });
  must(tasks.applyTaskChange(done.id, { status: "done" }));
  const capped = mkTask({ title: "Over budget on w2", workerThreadId: "t-w2" });
  must(tasks.applyTaskChange(capped.id, { status: "budget_stopped" }));

  const out = await wrapUpManagedWorkers({ orchestratorThreadId: "t-lead", userId: 1, action: "archive", workerIds: ["t-w2"] });
  assert.deepEqual(out.archived, ["t-w2"]);
  assert.ok(out.cancelledTasks.includes(open.id) && out.cancelledTasks.includes(running.id));
  assert.ok(!out.cancelledTasks.includes(done.id));
  assert.equal(tasks.getTask(capped.id)!.status, "budget_stopped", "its budget card is still open");
  assert.equal(tasks.getTask(open.id)!.status, "cancelled");
  assert.equal(tasks.getTask(running.id)!.status, "cancelled");
  assert.equal(tasks.getTask(done.id)!.status, "done");
  const last = tasks.listTaskEvents(running.id).at(-1)!;
  assert.deepEqual([last.kind, last.fromValue, last.toValue, last.note], ["status", "running", "cancelled", "worker wrapped up"]);
  assertReplayMatches(["t-lead"]);
});

test("rollover: tasks follow continued_in through carry/worker events; objective and artifacts are copied", () => {
  const t1 = mkTask({ title: "Carried task", workerThreadId: "t-w1" });
  const child = mkTask({ title: "Carried child", parentId: t1.id, model: "haiku", effort: "low" });
  must(tasks.createObjective({ orchestratorThreadId: "t-lead", userId: 1, text: "Lead goal before /clear", source: "user" }));
  const objBefore = tasks.currentObjective("t-lead")!;
  const artsBefore = tasks.listArtifacts("t-lead").length;
  createThread({ id: "t-lead-next", userId: 1, title: "Lead (continued)" });

  // The orchestrator's pane rolls over.
  db.transaction(() => carryOrchestrationOnSplit("t-lead", "t-lead-next", 1))();
  assert.equal(tasks.getTask(t1.id)!.orchestratorThreadId, "t-lead-next");
  assert.equal(tasks.getTask(child.id)!.orchestratorThreadId, "t-lead-next");
  assert.equal(tasks.listTaskTree("t-lead", { status: "all" }).length, 0);
  assert.ok(tasks.listTaskTree("t-lead-next").some((n) => n.id === t1.id && n.children.some((c) => c.id === child.id)));
  const carried = tasks.listTaskEvents(t1.id).at(-1)!;
  assert.deepEqual([carried.kind, carried.fromValue, carried.toValue], ["carry", "t-lead", "t-lead-next"]);
  const objAfter = tasks.currentObjective("t-lead-next")!;
  assert.equal(objAfter.text, objBefore.text);
  assert.equal(objAfter.seq, objBefore.seq);
  assert.equal(objAfter.supersedesId, objBefore.id);
  assert.equal(tasks.currentObjective("t-lead")!.id, objBefore.id, "the original stays");
  assert.equal(tasks.listArtifacts("t-lead-next").length, artsBefore);
  assert.equal(tasks.listArtifacts("t-lead").length, artsBefore);

  // A worker's pane rolls over.
  db.transaction(() => carryOrchestrationOnSplit("t-w1", "t-w1-next", 1))();
  assert.equal(tasks.getTask(t1.id)!.workerThreadId, "t-w1-next");
  const moved = tasks.listTaskEvents(t1.id).at(-1)!;
  assert.deepEqual([moved.kind, moved.fromValue, moved.toValue], ["worker", "t-w1", "t-w1-next"]);
  assertReplayMatches(["t-lead-next"]);
});

test("sessions: taskId is validated before launch and never attached on a failed start", async () => {
  db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, ?, 'ready', ?, 1)")
    .run("ws-acme", "Acme", dataDir, "botley", JSON.stringify({ sessions: { harnesses: [{ id: "shell" }], default: "shell" } }));
  const t = must(tasks.createTask({ orchestratorThreadId: "t-auth", title: "Start me", model: "sonnet", effort: "medium" })).task;
  const closed = must(tasks.createTask({ orchestratorThreadId: "t-auth", title: "Closed", model: "sonnet", effort: "medium" })).task;
  must(tasks.applyTaskChange(closed.id, { status: "done" }));
  const busy = must(tasks.createTask({ orchestratorThreadId: "t-auth", title: "Busy", model: "sonnet", effort: "medium", workerThreadId: "t-w1-next" })).task;
  must(tasks.applyTaskChange(busy.id, { status: "running" }));
  createThread({ id: "t-new-worker", userId: 1, title: "New worker" });
  const saved = { f: process.env.STRANGER_AGENTS_FEATURES, e: process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY };
  process.env.STRANGER_AGENTS_FEATURES = "orchestrator,sessions";
  process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
  const start = async (body: Record<string, unknown>) => {
    const res = await sessionsRoute.POST(req("/api/sessions", ownerKey, { method: "POST", body: { threadId: "t-new-worker", harness: "claude-code", workspaceId: "ws-acme", ...body } }));
    return { status: res.status, code: ((await res.json()) as { code?: string }).code };
  };
  try {
    assert.deepEqual(await start({ taskId: t.id }), { status: 400, code: "task_needs_orchestrator" });
    assert.deepEqual(await start({ taskId: "otk_missing", orchestratorThreadId: "t-auth" }), { status: 404, code: "task_not_found" });
    assert.deepEqual(await start({ taskId: t.id, orchestratorThreadId: "t-lead-2" }), { status: 409, code: "task_thread_mismatch" });
    assert.deepEqual(await start({ taskId: closed.id, orchestratorThreadId: "t-auth" }), { status: 409, code: "task_closed" });
    assert.deepEqual(await start({ taskId: busy.id, orchestratorThreadId: "t-auth" }), { status: 409, code: "task_busy" });
    // Passes the task checks, then the launch fails: the task stays queued and unassigned.
    assert.deepEqual(await start({ taskId: t.id, orchestratorThreadId: "t-auth" }), { status: 400, code: "harness_not_allowed" });
    assert.equal(tasks.getTask(t.id)!.status, "queued");
    assert.equal(tasks.getTask(t.id)!.workerThreadId, null);
  } finally {
    process.env.STRANGER_AGENTS_FEATURES = saved.f;
    if (saved.e === undefined) delete process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY;
    else process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = saved.e;
  }
  // What a successful start does: attach the worker and mark the task running, as one ledger write.
  // A sub-worker's task lives on the top orchestrator's tree, so the top thread is accepted too.
  store.linkWorker("t-auth", "t-sub", 1);
  assert.equal(tasks.taskAttachRefusal(t.id, ["t-sub", "t-auth"], "t-new-worker", 1), null);
  const attached = must(tasks.attachWorkerToTask(t.id, ["t-sub", "t-auth"], "t-new-worker", 1)).task;
  assert.equal(attached.status, "running");
  assert.equal(attached.workerThreadId, "t-new-worker");
  assert.deepEqual(tasks.listTaskEvents(t.id).slice(1).map((e) => e.kind), ["status", "worker"]);
  assert.equal(tasks.taskAttachRefusal(t.id, ["t-auth"], "t-new-worker", 2)?.code, "task_not_found", "another user's task");
  assertReplayMatches(["t-auth"]);
});

test("attach re-checks at write time: a task closed or taken during launch is left alone", () => {
  for (const id of ["t-race-a", "t-race-b"]) createThread({ id, userId: 1, title: id });
  const trees = ["t-auth"];
  // Two starts pass the pre-launch check; only the first attach wins.
  const contested = must(tasks.createTask({ orchestratorThreadId: "t-auth", title: "Contested", model: "sonnet", effort: "low" })).task;
  assert.equal(tasks.taskAttachRefusal(contested.id, trees, "t-race-a", 1), null);
  assert.equal(tasks.taskAttachRefusal(contested.id, trees, "t-race-b", 1), null);
  must(tasks.attachWorkerToTask(contested.id, trees, "t-race-a", 1));
  const second = tasks.attachWorkerToTask(contested.id, trees, "t-race-b", 1);
  assert.equal(!second.ok && second.code, "task_busy");
  assert.equal(tasks.getTask(contested.id)!.workerThreadId, "t-race-a");
  // Closed while the session launched: not flipped back to running.
  const closing = must(tasks.createTask({ orchestratorThreadId: "t-auth", title: "Closing", model: "sonnet", effort: "low" })).task;
  assert.equal(tasks.taskAttachRefusal(closing.id, trees, "t-race-a", 1), null);
  must(tasks.applyTaskChange(closing.id, { status: "cancelled" }));
  const late = tasks.attachWorkerToTask(closing.id, trees, "t-race-a", 1);
  assert.equal(!late.ok && late.code, "task_closed");
  assert.equal(tasks.getTask(closing.id)!.status, "cancelled");
  assert.equal(tasks.listTaskEvents(closing.id).length, 2, "a refused attach writes no events");
  // A pre-assigned worker is binding while the task is open; a failed attempt can go to a new worker.
  const assigned = must(tasks.createTask({ orchestratorThreadId: "t-auth", title: "Assigned", model: "sonnet", effort: "low", workerThreadId: "t-race-a" })).task;
  assert.equal(tasks.taskAttachRefusal(assigned.id, trees, "t-race-b", 1)?.code, "task_busy");
  assert.equal(tasks.taskAttachRefusal(assigned.id, trees, "t-race-a", 1), null);
  must(tasks.applyTaskChange(assigned.id, { status: "failed" }));
  must(tasks.attachWorkerToTask(assigned.id, trees, "t-race-b", 1));
  assert.deepEqual([tasks.getTask(assigned.id)!.workerThreadId, tasks.getTask(assigned.id)!.status], ["t-race-b", "running"]);
  assertReplayMatches(["t-auth"]);
});

test("a rejected change writes nothing; a note alone is its own event; deleting a worker thread keeps replay exact", () => {
  createThread({ id: "t-gone", userId: 1, title: "Short-lived worker" });
  const t = must(tasks.createTask({ orchestratorThreadId: "t-lead-2", title: "Invariants", model: "sonnet", effort: "low", workerThreadId: "t-gone" })).task;
  const bad = tasks.applyTaskChange(t.id, { status: "running", model: "   " });
  assert.equal(!bad.ok && bad.code, "model_required");
  assert.equal(tasks.getTask(t.id)!.status, "queued");
  assert.equal(tasks.listTaskEvents(t.id).length, 1, "no status event without its row change");

  const noted = must(tasks.applyTaskChange(t.id, { note: "waiting on CI" }));
  assert.equal(noted.changed, true);
  assert.deepEqual(tasks.listTaskEvents(t.id).map((e) => [e.kind, e.note]), [["created", null], ["note", "waiting on CI"]]);
  assert.equal(must(tasks.applyTaskChange(t.id, {})).changed, false);

  db.prepare("DELETE FROM threads WHERE id = 't-gone'").run();
  assert.equal(tasks.getTask(t.id)!.workerThreadId, "t-gone", "no FK action rewrites the row behind the ledger");
  assertReplayMatches(["t-lead-2"]);
});

test("routes: inbox:read lists, inbox:write patches, unscoped keys create, other keys and users are refused", async () => {
  const createRes = await tasksRoute.POST(req("/api/orchestrator/tasks", ownerKey, { method: "POST", body: {
    threadId: "t-auth", title: "Route task", model: "claude-opus-5-5", effort: "medium", workerThreadId: "t-w2",
  } }));
  assert.equal(createRes.status, 201);
  const { task } = (await createRes.json()) as { task: TasksModule.OrchestratorTask };
  assert.equal((await tasksRoute.POST(req("/api/orchestrator/tasks", ownerKey, { method: "POST", body: { threadId: "t-auth", title: "x", model: "sonnet" } }))).status, 400);
  assert.equal((await tasksRoute.POST(req("/api/orchestrator/tasks", ownerKey, { method: "POST", body: { threadId: "t-auth", title: "x", model: "sonnet", effort: "low", seat: "boss" } }))).status, 400);

  const objRes = await objectivesRoute.POST(req("/api/orchestrator/objectives", ownerKey, { method: "POST", body: { threadId: "t-auth", text: "Route goal", source: "user" } }));
  assert.equal(objRes.status, 201);
  const artRes = await artifactsRoute.POST(req("/api/orchestrator/artifacts", ownerKey, { method: "POST", body: { threadId: "t-auth", taskId: task.id, path: "notes.md", kind: "file" } }));
  assert.equal(artRes.status, 201);
  assert.equal((await artifactsRoute.POST(req("/api/orchestrator/artifacts", ownerKey, { method: "POST", body: { threadId: "t-auth", path: "notes.md", kind: "file" } }))).status, 200);

  const reads = (key: string) => Promise.all([
    tasksRoute.GET(req("/api/orchestrator/tasks?threadId=t-auth&status=all", key)),
    taskRoute.GET(req(`/api/orchestrator/tasks/${task.id}`, key), idParams(task.id)),
    objectivesRoute.GET(req("/api/orchestrator/objectives?threadId=t-auth", key)),
    artifactsRoute.GET(req("/api/orchestrator/artifacts?threadId=t-auth", key)),
  ]).then((rs) => rs.map((r) => r.status));
  for (const key of [readKey, rwKey, ownerKey]) assert.deepEqual(await reads(key), [200, 200, 200, 200]);
  assert.deepEqual(await reads(workerKey), [401, 401, 401, 401]);
  assert.deepEqual(await reads(otherKey), [403, 403, 403, 403]);

  const tree = (await (await tasksRoute.GET(req("/api/orchestrator/tasks?threadId=t-auth&status=all", readKey))).json()) as { items: TasksModule.TaskNode[] };
  assert.ok(tree.items.some((n) => n.id === task.id));
  const objs = (await (await objectivesRoute.GET(req("/api/orchestrator/objectives?threadId=t-auth", readKey))).json()) as { current: TasksModule.Objective };
  assert.equal(objs.current.text, "Route goal");

  const patch = (key: string, body: unknown, id = task.id) => taskRoute.PATCH(req(`/api/orchestrator/tasks/${id}`, key, { method: "PATCH", body }), idParams(id));
  const pin = { model: "claude-fable-5-2", effort: "low", pinned: true, note: "badge pin" };
  assert.equal((await patch(readKey, pin)).status, 401, "inbox:read can't patch");
  assert.equal((await patch(workerKey, pin)).status, 401);
  assert.equal((await patch(otherKey, pin)).status, 403);
  assert.equal((await patch(rwKey, { effort: "huge" })).status, 400);
  assert.equal((await patch(rwKey, { pinned: "yes" })).status, 400);
  assert.equal((await patch(rwKey, { status: "done" }, "otk_missing")).status, 404);
  const pinned = await patch(rwKey, pin);
  assert.equal(pinned.status, 200);
  const body = (await pinned.json()) as { task: TasksModule.OrchestratorTask; changed: boolean };
  assert.deepEqual([body.task.model, body.task.effort, body.task.pinned, body.changed], ["claude-fable-5-2", "low", true, true]);
  const history = (await (await taskRoute.GET(req(`/api/orchestrator/tasks/${task.id}`, readKey), idParams(task.id))).json()) as { events: TasksModule.TaskEvent[] };
  assert.deepEqual(history.events.map((e) => e.kind), ["created", "escalate", "pin"]);
  assert.equal(history.events.at(-1)!.note, "badge pin");
  const noteOnly = await patch(rwKey, { note: "checked in" });
  assert.equal(((await noteOnly.json()) as { changed: boolean }).changed, true);

  // Scoped phone keys and other users can't create.
  for (const [route, body] of [
    [tasksRoute, { threadId: "t-auth", title: "x", model: "sonnet", effort: "low" }],
    [objectivesRoute, { threadId: "t-auth", text: "x", source: "user" }],
    [artifactsRoute, { threadId: "t-auth", path: "y", kind: "note" }],
  ] as const) {
    assert.equal((await route.POST(req("/api/x", rwKey, { method: "POST", body }))).status, 401);
    assert.equal((await route.POST(req("/api/x", otherKey, { method: "POST", body }))).status, 403);
  }
});

test("routes 404 while the orchestrator flag is off", async () => {
  const saved = process.env.STRANGER_AGENTS_FEATURES;
  process.env.STRANGER_AGENTS_FEATURES = "";
  try {
    assert.equal((await tasksRoute.GET(req("/api/orchestrator/tasks?threadId=t-auth", ownerKey))).status, 404);
    assert.equal((await tasksRoute.POST(req("/api/orchestrator/tasks", ownerKey, { method: "POST", body: { threadId: "t-auth" } }))).status, 404);
    assert.equal((await taskRoute.PATCH(req("/api/orchestrator/tasks/x", ownerKey, { method: "PATCH", body: {} }), idParams("x"))).status, 404);
    assert.equal((await taskRoute.GET(req("/api/orchestrator/tasks/x", ownerKey), idParams("x"))).status, 404);
    assert.equal((await objectivesRoute.GET(req("/api/orchestrator/objectives?threadId=t-auth", ownerKey))).status, 404);
    assert.equal((await objectivesRoute.POST(req("/api/orchestrator/objectives", ownerKey, { method: "POST", body: {} }))).status, 404);
    assert.equal((await artifactsRoute.GET(req("/api/orchestrator/artifacts?threadId=t-auth", ownerKey))).status, 404);
    assert.equal((await artifactsRoute.POST(req("/api/orchestrator/artifacts", ownerKey, { method: "POST", body: {} }))).status, 404);
  } finally {
    process.env.STRANGER_AGENTS_FEATURES = saved;
  }
});
