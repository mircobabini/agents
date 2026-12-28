// Orchestrator scope titles (chat.smart_titles + orchestrator): orchestrator chats are named from
// what they coordinate (objectives, open tasks, active workers), never from their first message.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as DbModule from "../lib/db";
import type * as SmartModule from "../lib/smart-titles";
import type * as PassModule from "../lib/smart-titles-pass";
import type * as TasksModule from "../lib/orchestrator/tasks";
import type * as StoreModule from "../lib/orchestrator/store";
import type * as InboxModule from "../lib/inbox";

const dataDir = mkdtempSync(join(tmpdir(), "orch-scope-title-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_FEATURES = "orchestrator,chat.smart_titles";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const {
  SCOPE_TITLE_MIN_INTERVAL_MS,
  buildScopeTitlePrompt,
  hasScope,
  scopeAlreadyTitled,
  scopeCooldownActive,
  scopeSignature,
}: typeof SmartModule = await import("../lib/smart-titles" + ".ts");
const { getDb, createThread, getThread, updateThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { orchestratorScope, orchestratorScopeTitleStep, resetScopeTitleMarks, runOrchestratorScopeTitlePass, runSmartTitlesPass }: typeof PassModule = await import("../lib/smart-titles-pass" + ".ts");
const tasks: typeof TasksModule = await import("../lib/orchestrator/tasks" + ".ts");
const store: typeof StoreModule = await import("../lib/orchestrator/store" + ".ts");
const { listInboxStates }: typeof InboxModule = await import("../lib/inbox" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (1, 'owner@example.com', 'Owner', 'admin', 'team')").run();
const ws = db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, 'botley', 'ready', ?, 1)");
ws.run("ws-orch", "Acme Orchestrator", dataDir, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }], orchestrator: true } }));
ws.run("ws-billing", "billing-api", dataDir, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }] } }));
ws.run("ws-docs", "docs-site", dataDir, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }] } }));
db.prepare("INSERT INTO projects (id, user_id, name) VALUES ('p-mobile', 1, 'Mobile app')").run();

createThread({ id: "t-orch", userId: 1, title: "Can you look at the first thing", workspaceId: "ws-orch" });
createThread({ id: "t-w1", userId: 1, title: "Fix invoice rounding", workspaceId: "ws-billing" });
createThread({ id: "t-w2", userId: 1, title: "Rewrite install guide", workspaceId: "ws-docs" });
createThread({ id: "t-w3", userId: 1, title: "Old finished worker", workspaceId: "ws-docs" });
createThread({ id: "t-w4", userId: 1, title: "New chat" });
createThread({ id: "t-w5", userId: 1, title: "Push notification crash", projectId: "p-mobile" });
for (const w of ["t-w1", "t-w2", "t-w3", "t-w4", "t-w5"]) assert.ok(store.linkWorker("t-orch", w, 1));
// An archived worker no longer counts toward the scope.
db.prepare("INSERT INTO thread_marks (user_id, thread_id, archived_at) VALUES (1, 't-w3', strftime('%Y-%m-%d %H:%M:%f', 'now'))").run();

test("scope reads newest objectives, open top-level tasks, and active named workers with where they run", () => {
  assert.deepEqual(orchestratorScope("t-orch").objectives, []);
  tasks.createObjective({ orchestratorThreadId: "t-orch", userId: 1, text: "Ship billing fixes", source: "user" });
  tasks.createObjective({ orchestratorThreadId: "t-orch", userId: 1, text: "Refresh the docs", source: "orchestrator" });
  const open = tasks.createTask({ orchestratorThreadId: "t-orch", title: "Rounding bug", model: "m", effort: "low" });
  const closed = tasks.createTask({ orchestratorThreadId: "t-orch", title: "Closed task", model: "m", effort: "low" });
  assert.ok(open.ok && closed.ok);
  if (closed.ok) tasks.applyTaskChange(closed.task.id, { status: "cancelled", note: "test" });
  if (open.ok) tasks.createTask({ orchestratorThreadId: "t-orch", parentId: open.task.id, title: "Child task", model: "m", effort: "low" });

  const scope = orchestratorScope("t-orch");
  assert.deepEqual(scope.objectives, ["Refresh the docs", "Ship billing fixes"]);
  assert.deepEqual(scope.tasks, ["Rounding bug"], "closed and child tasks are left out");
  const byTitle = new Map(scope.workers.map((w) => [w.title, w]));
  assert.deepEqual([...byTitle.keys()].sort(), ["Fix invoice rounding", "Push notification crash", "Rewrite install guide"], "archived and untitled workers are left out");
  assert.equal(byTitle.get("Fix invoice rounding")?.workspace, "billing-api");
  assert.equal(byTitle.get("Push notification crash")?.project, "Mobile app");
  assert.equal(hasScope(scope), true);
  assert.equal(hasScope({ objectives: [], tasks: [], workers: [] }), false);
});

test("scope prompt lists every source and asks for project names, not the first message", () => {
  const prompt = buildScopeTitlePrompt({ scope: orchestratorScope("t-orch"), previousTitle: "Billing, Docs" });
  assert.match(prompt, /orchestrator chat/);
  assert.match(prompt, /Objectives \(newest first\):\n- Refresh the docs\n- Ship billing fixes/);
  assert.match(prompt, /Open tasks:\n- Rounding bug/);
  assert.match(prompt, /- Fix invoice rounding \(workspace: billing-api\)/);
  assert.match(prompt, /- Push notification crash \(project: Mobile app\)/);
  assert.match(prompt, /Its current title is "Billing, Docs"/);
  assert.match(prompt, /separated by commas/);
  assert.doesNotMatch(prompt, /Can you look at the first thing/, "the first message is never an input");
  const bare = buildScopeTitlePrompt({ scope: { objectives: [], tasks: [], workers: [{ title: "Solo" }] } });
  assert.doesNotMatch(bare, /Objectives|Open tasks|current title/);
});

test("signature ignores order and case, and changes when the scope does", () => {
  const a = { objectives: ["A"], tasks: ["x", "y"], workers: [{ title: "W1", workspace: "ws" }, { title: "W2" }] };
  const b = { objectives: ["a"], tasks: ["y", "x"], workers: [{ title: "W2" }, { title: "w1", workspace: "WS" }] };
  assert.equal(scopeSignature(a), scopeSignature(b));
  assert.notEqual(scopeSignature(a), scopeSignature({ ...a, workers: [{ title: "W1", workspace: "ws" }] }));
});

test("cooldown holds within a generation; a reset or a new scope clears the titled mark", () => {
  const st = { gen: 0, attemptAt: 1_000, titledSig: "s1" };
  assert.equal(scopeCooldownActive(undefined, 0, 1_000), false);
  assert.equal(scopeCooldownActive(st, 0, 1_000 + SCOPE_TITLE_MIN_INTERVAL_MS - 1), true);
  assert.equal(scopeCooldownActive(st, 0, 1_000 + SCOPE_TITLE_MIN_INTERVAL_MS), false);
  assert.equal(scopeCooldownActive(st, 1, 1_001), false, "a reset titles again right away");
  assert.equal(scopeAlreadyTitled(st, 0, "s1"), true);
  assert.equal(scopeAlreadyTitled(st, 0, "s2"), false);
  assert.equal(scopeAlreadyTitled(st, 1, "s1"), false);
  assert.equal(scopeAlreadyTitled({ ...st, titledSig: null }, 0, "s1"), false);
});

test("a failed model call is retried after the cooldown for the same scope; a success is not repeated", async () => {
  createThread({ id: "t-orch-retry", userId: 1, title: "First message placeholder", workspaceId: "ws-orch" });
  createThread({ id: "t-retry-w", userId: 1, title: "Fix invoice rounding", workspaceId: "ws-billing" });
  assert.ok(store.linkWorker("t-orch-retry", "t-retry-w", 1));
  resetScopeTitleMarks();
  const prompts: string[] = [];
  const fail = async (p: string) => { prompts.push(p); throw new Error("model timeout"); };
  const ok = async (p: string) => { prompts.push(p); return "Billing"; };
  const t0 = 10_000_000;

  await assert.rejects(orchestratorScopeTitleStep("t-orch-retry", t0, fail), /model timeout/);
  assert.equal(getThread("t-orch-retry")?.title, "First message placeholder");
  assert.equal(await orchestratorScopeTitleStep("t-orch-retry", t0 + 1_000, ok), null, "inside the cooldown nothing is attempted");
  assert.equal(prompts.length, 1);

  assert.equal(await orchestratorScopeTitleStep("t-orch-retry", t0 + SCOPE_TITLE_MIN_INTERVAL_MS, ok), "Billing", "same scope retries after the cooldown");
  assert.equal(prompts.length, 2);
  assert.equal(getThread("t-orch-retry")?.title, "Billing");
  assert.equal(getThread("t-orch-retry")?.title_smart, 2);

  assert.equal(await orchestratorScopeTitleStep("t-orch-retry", t0 + SCOPE_TITLE_MIN_INTERVAL_MS * 3, ok), null, "a titled scope isn't asked again");
  assert.equal(prompts.length, 2);

  createThread({ id: "t-retry-w2", userId: 1, title: "Rewrite install guide", workspaceId: "ws-docs" });
  assert.ok(store.linkWorker("t-orch-retry", "t-retry-w2", 1));
  const both = async (p: string) => { prompts.push(p); return "Billing, Docs"; };
  assert.equal(await orchestratorScopeTitleStep("t-orch-retry", t0 + SCOPE_TITLE_MIN_INTERVAL_MS * 4, both), "Billing, Docs", "a changed scope retitles");
  assert.match(prompts[2], /Its current title is "Billing"/);

  updateThread("t-orch-retry", { title: "Mine", titleManual: true });
  assert.equal(await orchestratorScopeTitleStep("t-orch-retry", t0 + SCOPE_TITLE_MIN_INTERVAL_MS * 9, both), null);
  assert.equal(getThread("t-orch-retry")?.title, "Mine");
});

test("scope finds active workers behind hundreds of archived ones (filtered and limited in SQL)", async () => {
  createThread({ id: "t-orch-big", userId: 1, title: "Big orch", workspaceId: "ws-orch" });
  const archive = db.prepare("INSERT INTO thread_marks (user_id, thread_id, archived_at) VALUES (1, ?, '2099-01-01 00:00:00.000')");
  const old = db.prepare("UPDATE threads SET updated_at = '2026-01-01 00:00:00', last_reply_at = '2026-01-01 00:00:00' WHERE id = ?");
  for (let i = 0; i < 300; i++) {
    createThread({ id: `t-big-a${i}`, userId: 1, title: `Archived worker ${i}` });
    assert.ok(store.linkWorker("t-orch-big", `t-big-a${i}`, 1));
    archive.run(`t-big-a${i}`);
  }
  for (let i = 0; i < 2; i++) {
    createThread({ id: `t-big-live${i}`, userId: 1, title: `Live worker ${i}` });
    assert.ok(store.linkWorker("t-orch-big", `t-big-live${i}`, 1));
    old.run(`t-big-live${i}`); // older than every archived row, so a fetch-then-slice would miss them
  }
  // A reply after archiving brings a worker back into scope (inbox isArchived semantics, ISO stamp).
  createThread({ id: "t-big-back", userId: 1, title: "Unarchived by a reply" });
  assert.ok(store.linkWorker("t-orch-big", "t-big-back", 1));
  db.prepare("INSERT INTO thread_marks (user_id, thread_id, archived_at) VALUES (1, 't-big-back', '2026-02-01 00:00:00.000')").run();
  db.prepare("UPDATE threads SET last_reply_at = '2026-03-01T00:00:00.000Z' WHERE id = 't-big-back'").run();

  const titles = orchestratorScope("t-orch-big").workers.map((w) => w.title).sort();
  assert.deepEqual(titles, ["Live worker 0", "Live worker 1", "Unarchived by a reply"]);
});

test("first-prompt smart title and scope pass leave orchestrators alone without a classifier, and manual titles win", async () => {
  // No models.json in tests, so no classifier: neither pass may write or throw.
  runSmartTitlesPass("t-orch", "Can you look at the first thing");
  runOrchestratorScopeTitlePass("t-orch");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getThread("t-orch")?.title, "Can you look at the first thing");
  assert.ok(!getThread("t-orch")?.title_smart);
  updateThread("t-orch", { title: "My orch", titleManual: true });
  runOrchestratorScopeTitlePass("t-orch");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getThread("t-orch")?.title, "My orch");
});

test("a managed worker running in the orchestrator workspace is not an orchestrator (inbox mark, scope title)", async () => {
  createThread({ id: "t-orch-w", userId: 1, title: "Lead", workspaceId: "ws-orch" });
  createThread({ id: "t-worker-in-orch", userId: 1, title: "Worker in orch workspace", workspaceId: "ws-orch" });
  createThread({ id: "t-worker-child", userId: 1, title: "Its own child", workspaceId: "ws-billing" });
  createThread({ id: "t-plain", userId: 1, title: "Plain chat", workspaceId: "ws-billing" });
  assert.ok(store.linkWorker("t-orch-w", "t-worker-in-orch", 1));
  assert.ok(store.linkWorker("t-worker-in-orch", "t-worker-child", 1)); // gives it a scope, so only the worker check stops it

  const marks = new Map(listInboxStates(1, ["t-orch-w", "t-worker-in-orch", "t-plain"]).map((r) => [r.id, r.orchestrator]));
  assert.deepEqual(Object.fromEntries(marks), { "t-orch-w": true, "t-worker-in-orch": false, "t-plain": false });

  resetScopeTitleMarks();
  let calls = 0;
  const gen = async () => { calls++; return "Should not be used"; };
  assert.equal(await orchestratorScopeTitleStep("t-worker-in-orch", 1, gen), null);
  assert.equal(calls, 0);
  assert.equal(getThread("t-worker-in-orch")?.title, "Worker in orch workspace");
});
