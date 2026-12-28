// App-side jobs service on a throwaway DATA_DIR: durable onComplete, result privacy, stale-worker fan-out.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { JobResult, JobTypeDefinition } from "../lib/jobs/types.ts";

const dataDir = mkdtempSync(join(tmpdir(), "jobs-service-"));
process.env.DATA_DIR = dataDir;
process.env.JOBS_HOOK_RETRY_MS = "1";
process.env.JOBS_HOOK_ATTEMPTS = "3";
register("../scripts/test-ts-loader.mjs", import.meta.url);

// Bundled plugins load through require(), which the test loader doesn't provide; their load errors are noise here.
const quiet = console.error;
console.error = () => {};
const { addFilter } = await import("../lib/plugins/hooks.ts");
const { createThread, getDb, getMessagesForThread } = await import("../lib/db.ts");
const store = await import("../lib/jobs/store.ts");
const svc = await import("../lib/jobs/service.ts");
console.error = quiet;

const calls = { hooked: 0, parent: 0 };
let failNext = 0;
const hookErrors: string[] = [];

const exec = { executor: "exec" as const, allowedProfiles: ["*"], command: () => ["true"] };
const testTypes: JobTypeDefinition[] = [
  {
    ...exec,
    id: "test:hooked",
    label: "Hooked",
    input: z.object({}).passthrough(),
    onComplete: (result: JobResult) => {
      calls.hooked += 1;
      if (failNext > 0) {
        failNext -= 1;
        throw new Error("publish exploded");
      }
      return { ...result, summary: `${result.summary ?? ""} +published`, data: { published: true } };
    },
  },
  {
    ...exec,
    id: "test:parent",
    label: "Parent",
    input: z.object({}).passthrough(),
    spawns: ["test:hooked"],
    children: () => [{ type: "test:hooked", input: {} }],
    onComplete: (result: JobResult, ctx) => {
      calls.parent += 1;
      return { ...result, summary: `children: ${ctx.children.map((c) => c.result?.summary).join(", ")}` };
    },
  },
  { ...exec, id: "test:spawner", label: "Spawner", input: z.object({}).passthrough(), spawns: ["test:newws"] },
  { ...exec, id: "test:newws", label: "New workspace", input: z.object({}).passthrough(), workspace: { mode: "new" } },
];
addFilter("jobs:types", (types: JobTypeDefinition[]) => [...types, ...testTypes]);

const db = getDb();
db.prepare("INSERT INTO users (id, email, role) VALUES (1, 'admin@example.com', 'admin')").run();
db.prepare("INSERT INTO users (id, email, role) VALUES (2, 'member@example.com', 'member')").run();

after(() => rmSync(dataDir, { recursive: true, force: true }));

function claimed(jobType: string, threadId: string | null, runner = "w1") {
  const id = store.insertRun(db, { jobType, input: {}, executor: "exec", requires: ["exec"], threadId, requestedBy: 1 });
  db.prepare("UPDATE runs SET priority = 100 WHERE id = ?").run(id);
  const got = store.claimRuns(db, { runnerId: runner, capabilities: ["exec"], max: 1, leaseMs: 60_000 });
  assert.equal(got[0]?.id, id);
  return id;
}

const workspaceCount = () => (db.prepare("SELECT COUNT(*) AS n FROM workspaces").get() as { n: number }).n;
const messages = (threadId: string) => getMessagesForThread(threadId).filter((m) => m.id.startsWith("job-"));

test("a crash between completeRun and onComplete: the sweep runs onComplete once, then notifies", async () => {
  const thread = createThread({ userId: 1, title: "crash" });
  const id = claimed("test:hooked", thread.id);
  calls.hooked = 0;
  // What finishRun commits before afterTransition; the app "dies" here.
  const out = store.completeRun(db, id, "w1", { status: "ok", result: { summary: "built" }, hooks: true });
  assert.ok(out.ok);
  let run = store.getRun(db, id)!;
  assert.equal(run.hooks_done_at, null);
  assert.ok(!store.pendingNotifications(db).some((r) => r.id === id), "no completion message before the hooks ran");

  await svc.sweepJobs();
  run = store.getRun(db, id)!;
  assert.equal(calls.hooked, 1);
  assert.ok(run.hooks_done_at);
  assert.equal(store.parseJson<JobResult>(run.result, {}).summary, "built +published");
  const posted = messages(thread.id);
  assert.equal(posted.length, 1);
  assert.match(posted[0].parts, /built \+published/);

  await svc.sweepJobs();
  assert.equal(calls.hooked, 1, "onComplete is not re-run once done");
  assert.equal(messages(thread.id).length, 1);
});

test("a failing onComplete is retried by the sweep and the message waits for it", async () => {
  const thread = createThread({ userId: 1, title: "retry" });
  const id = claimed("test:hooked", thread.id);
  calls.hooked = 0;
  failNext = 2;
  const quietErr = console.error;
  console.error = (...a: unknown[]) => hookErrors.push(String(a[0]));
  try {
    await svc.finishRun(id, "w1", { status: "ok", result: { summary: "built" } });
    let run = store.getRun(db, id)!;
    assert.equal(run.status, "ok");
    assert.equal(run.hooks_attempts, 1);
    assert.match(run.hooks_error ?? "", /publish exploded/);
    assert.equal(messages(thread.id).length, 0);
    await new Promise((r) => setTimeout(r, 5));
    await svc.sweepJobs();
    assert.equal(store.getRun(db, id)!.hooks_attempts, 2);
    assert.equal(messages(thread.id).length, 0);
    await new Promise((r) => setTimeout(r, 5));
    await svc.sweepJobs();
    run = store.getRun(db, id)!;
    assert.equal(calls.hooked, 3);
    assert.ok(run.hooks_done_at);
    assert.equal(run.status, "ok");
    assert.equal(messages(thread.id).length, 1);
  } finally {
    console.error = quietErr;
  }
});

test("onComplete that keeps failing ends the run as error after the attempt cap, with the reason", async () => {
  const thread = createThread({ userId: 1, title: "give up" });
  const id = claimed("test:hooked", thread.id);
  failNext = 99;
  const quietErr = console.error;
  console.error = () => {};
  try {
    await svc.finishRun(id, "w1", { status: "ok", result: { summary: "built" } });
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
      await svc.sweepJobs();
    }
    const run = store.getRun(db, id)!;
    assert.equal(run.status, "error");
    assert.equal(run.hooks_attempts, 3);
    assert.match(run.error ?? "", /completion step failed 3 times: publish exploded/);
    const posted = messages(thread.id);
    assert.equal(posted.length, 1);
    assert.match(posted[0].parts, /failed/);
  } finally {
    console.error = quietErr;
    failNext = 0;
  }
});

test("a parent doesn't settle until its child's onComplete has run", async () => {
  const thread = createThread({ userId: 1, title: "parent" });
  const parent = svc.enqueueJob({ userId: 1, type: "test:parent", input: {}, threadId: thread.id });
  assert.equal(parent.status, "waiting_children");
  const child = store.childrenOf(db, parent.id)[0];
  db.prepare("UPDATE runs SET priority = 100 WHERE id = ?").run(child.id);
  store.claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: 60_000 });
  calls.hooked = 0;
  calls.parent = 0;
  store.completeRun(db, child.id, "w1", { status: "ok", result: { summary: "child built" }, hooks: true });
  await svc.settleParent(parent.id);
  assert.equal(store.getRun(db, parent.id)!.status, "waiting_children", "child hooks still pending");
  assert.equal(calls.parent, 0);

  await svc.sweepJobs();
  const done = store.getRun(db, parent.id)!;
  assert.equal(done.status, "ok");
  assert.ok(done.hooks_done_at);
  assert.equal(calls.hooked, 1);
  assert.equal(calls.parent, 1);
  assert.equal(store.parseJson<JobResult>(done.result, {}).summary, "children: child built +published");
  assert.equal(messages(thread.id).length, 1);
});

test("serializeRun keeps result and usage for the requester/admin view; the card fields stay public", async () => {
  const thread = createThread({ userId: 1, title: "privacy" });
  const id = claimed("test:hooked", thread.id);
  await svc.finishRun(id, "w1", {
    status: "ok",
    result: { summary: "built", files: ["artifacts/out.txt"], stderrTail: "the secret brief" },
    usage: { costUsd: 1 },
  });
  const run = store.getRun(db, id)!;
  const shared = svc.serializeRun(run) as Record<string, unknown>;
  assert.equal(shared.result, undefined);
  assert.equal(shared.usage, undefined);
  assert.equal(shared.input, undefined);
  assert.doesNotMatch(JSON.stringify(shared), /secret brief/);
  assert.equal(shared.summary, "built +published");
  assert.deepEqual((shared.outputs as Array<{ path: string }>).map((o) => o.path), ["artifacts/out.txt"]);
  const own = svc.serializeRun(run, { includePrivate: true }) as Record<string, unknown>;
  assert.match(JSON.stringify(own.result), /secret brief/);
  assert.deepEqual(own.usage, { costUsd: 1 });
  assert.deepEqual(own.input, {});
  assert.match(svc.completionText(run), /built \+published[\s\S]*artifacts\/out\.txt/);
});

test("a stale worker's fan-out is refused before any child workspace is built", async () => {
  const id = claimed("test:spawner", null, "w1");
  const before = workspaceCount();
  await assert.rejects(
    svc.finishRun(id, "w-stale", { status: "ok", result: { children: [{ type: "test:newws", input: {} }] } }),
    (e: unknown) => e instanceof svc.JobError && e.status === 409,
  );
  assert.equal(workspaceCount(), before);
  assert.equal(store.getRun(db, id)!.status, "running");
});

test("child workspaces are removed when fan-out fails partway or a cancel wins", async () => {
  const before = workspaceCount();
  const bad = claimed("test:spawner", null);
  const quietErr = console.error;
  console.error = () => {};
  try {
    await svc.finishRun(bad, "w1", {
      status: "ok",
      result: { children: [{ type: "test:newws", input: {} }, { type: "test:hooked", input: {} }] },
    });
  } finally {
    console.error = quietErr;
  }
  let run = store.getRun(db, bad)!;
  assert.equal(run.status, "error");
  assert.match(run.error ?? "", /may not queue test:hooked/);
  assert.equal(workspaceCount(), before, "the first child's workspace was removed");

  const cancelled = claimed("test:spawner", null);
  store.cancelRun(db, cancelled);
  await svc.finishRun(cancelled, "w1", { status: "ok", result: { children: [{ type: "test:newws", input: {} }] } });
  run = store.getRun(db, cancelled)!;
  assert.equal(run.status, "cancelled");
  assert.equal(store.childrenOf(db, cancelled).length, 0);
  assert.equal(workspaceCount(), before);

  const good = claimed("test:spawner", null);
  await svc.finishRun(good, "w1", { status: "ok", result: { children: [{ type: "test:newws", input: {} }] } });
  assert.equal(store.getRun(db, good)!.status, "waiting_children");
  assert.equal(workspaceCount(), before + 1, "a recorded child keeps its workspace");
});

test("runs that finished before the hooks columns existed are treated as done", () => {
  const Database = db.constructor as new (path: string) => typeof db;
  const legacy = new Database(join(dataDir, "legacy.db"));
  legacy.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY AUTOINCREMENT, job_type TEXT NOT NULL, title TEXT, input TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'queued', trigger TEXT NOT NULL DEFAULT 'api', executor TEXT NOT NULL, thread_id TEXT, workspace_id TEXT,
    parent_run_id INTEGER, requested_by INTEGER, agent_slug TEXT, requires TEXT NOT NULL DEFAULT '[]', priority INTEGER NOT NULL DEFAULT 0,
    attempt INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 1, timeout_ms INTEGER NOT NULL DEFAULT 1800000, session_id TEXT,
    runner_id TEXT, lease_expires_at TEXT, heartbeat_at TEXT, cancel_requested_at TEXT, progress TEXT, progress_log TEXT NOT NULL DEFAULT '[]',
    result TEXT, error TEXT, usage TEXT, notified_at TEXT, created_at TEXT NOT NULL, claimed_at TEXT, started_at TEXT, finished_at TEXT,
    updated_at TEXT NOT NULL)`);
  legacy.prepare("INSERT INTO runs (job_type, status, executor, thread_id, created_at, updated_at, finished_at) VALUES ('x', 'ok', 'exec', 't', 'a', 'a', 'b')").run();
  legacy.prepare("INSERT INTO runs (job_type, status, executor, created_at, updated_at) VALUES ('x', 'queued', 'exec', 'a', 'a')").run();
  store.ensureJobsSchema(legacy);
  store.ensureJobsSchema(legacy);
  assert.equal(store.getRun(legacy, 1)!.hooks_done_at, "b");
  assert.equal(store.getRun(legacy, 2)!.hooks_done_at, null);
  assert.equal(store.pendingHooks(legacy).length, 0);
  assert.equal(store.pendingNotifications(legacy).length, 1);
  legacy.close();
});
