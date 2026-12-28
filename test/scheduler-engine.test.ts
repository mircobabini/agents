// In-app scheduler engine (lib/scheduler/engine.ts): startup recovery, due-job claiming, misfire
// collapse, run outcomes, failure counters, timeouts, feature gating, history pruning and shutdown.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type * as EngineModule from "../lib/scheduler/engine";
import type * as DbModule from "../lib/db";
import type * as HooksModule from "../lib/plugins/hooks";
import type { SchedulerJobType } from "../lib/scheduler/types";

const dataDir = mkdtempSync(join(tmpdir(), "scheduler-engine-"));
process.env.DATA_DIR = dataDir;
process.env.SCHEDULER_MAX_CONCURRENT = "20";
process.env.STRANGER_AGENTS_FEATURES = "-sessions";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { startScheduler }: typeof EngineModule = await import("../lib/scheduler/engine" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const { addFilter, addAction }: typeof HooksModule = await import("../lib/plugins/hooks" + ".ts");

const db = getDb();
const MIN = 60_000;
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

// ─── Synthetic job types ───

const seenConfigs: unknown[] = [];
let slowSignal: AbortSignal | null = null;
let hangSignal: AbortSignal | null = null;
const waitForAbort = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));

const jobType = (id: string, run: SchedulerJobType["run"], extra: Partial<SchedulerJobType> = {}): SchedulerJobType => ({
  id,
  label: id,
  configSchema: z.object({}).passthrough(),
  defaults: {},
  maxRuntimeMs: 10_000,
  run,
  ...extra,
});

const TYPES: SchedulerJobType[] = [
  jobType("test.ok", async (config) => {
    seenConfigs.push(config);
    return { summary: "did acme" };
  }, { configSchema: z.object({ label: z.string(), size: z.number() }), defaults: { label: "default", size: 1 } }),
  jobType("test.partial", async () => ({ status: "partial", summary: "p".repeat(5000) })),
  jobType("test.fail", async () => {
    throw new Error("boom " + "y".repeat(3000));
  }),
  // A stuck job that ignores its abort signal; only the engine's timeout can end it.
  jobType("test.slow", (_config, ctx) => {
    slowSignal = ctx.signal;
    return new Promise(() => {});
  }, { maxRuntimeMs: 30 }),
  jobType("test.hang", (_config, ctx) => {
    hangSignal = ctx.signal;
    return waitForAbort(ctx.signal);
  }),
  jobType("test.gated", async () => ({ summary: "should not run" }), { feature: "sessions" }),
  jobType("test.strict", async () => ({ summary: "should not run" }), { configSchema: z.object({ n: z.number() }) }),
];
addFilter("scheduler:jobTypes", (types: SchedulerJobType[]) => [...types, ...TYPES]);

const finished: Array<{ id: number; status: string }> = [];
addAction("scheduler:runFinished", (row: { id: number; status: string }) => finished.push({ id: row.id, status: row.status }), 1);
addAction("scheduler:runFinished", () => {
  throw new Error("hook exploded");
}, 20);

// ─── Fixtures ───

type JobOpts = { interval?: number; next?: number | null; enabled?: number; archived?: boolean; config?: string; failures?: number };
function addJob(name: string, type: string, o: JobOpts = {}): number {
  return Number(
    db.prepare(
      `INSERT INTO scheduled_jobs (name, job_type, schedule_kind, interval_seconds, config, enabled, next_run_at, archived_at, consecutive_failures)
       VALUES (?, ?, 'interval', ?, ?, ?, ?, ?, ?)`,
    ).run(
      name, type, o.interval ?? 3600, o.config ?? "{}", o.enabled ?? 1,
      o.next === null ? null : iso(o.next ?? now - MIN), o.archived ? iso(now) : null, o.failures ?? 0,
    ).lastInsertRowid,
  );
}
function addRun(jobId: number, status: string, trigger: string, runnerId: string | null, scheduledFor: string | null = null): number {
  return Number(
    db.prepare(
      `INSERT INTO job_runs (job_id, job_name, job_type, config_snapshot, trigger, scheduled_for, status, runner_id)
       VALUES (?, 'acme', 'test.ok', '{"label":"manual","size":2}', ?, ?, ?, ?)`,
    ).run(jobId, trigger, scheduledFor, status, runnerId).lastInsertRowid,
  );
}

type Run = { id: number; job_id: number; status: string; trigger: string; scheduled_for: string | null; runner_id: string | null; summary: string | null; error: string | null; duration_ms: number | null; finished_at: string | null };
type Job = { next_run_at: string | null; last_status: string | null; last_run_at: string | null; last_success_at: string | null; consecutive_failures: number };
const runsFor = (jobId: number) => db.prepare("SELECT * FROM job_runs WHERE job_id = ? ORDER BY id").all(jobId) as Run[];
const runById = (id: number) => db.prepare("SELECT * FROM job_runs WHERE id = ?").get(id) as Run;
const jobRow = (id: number) => db.prepare("SELECT * FROM scheduled_jobs WHERE id = ?").get(id) as Job;
const state = (key: string) => (db.prepare("SELECT value FROM scheduler_state WHERE key = ?").get(key) as { value: string } | undefined)?.value;

const okNext = now - MIN;
const misfireNext = now - 24 * 60 * MIN;
const J = {
  ok: addJob("acme ok", "test.ok", { next: okNext, config: '{"label":"acme"}' }),
  partial: addJob("acme partial", "test.partial", { failures: 4 }),
  fail: addJob("acme fail", "test.fail", { failures: 2 }),
  slow: addJob("acme slow", "test.slow"),
  hang: addJob("acme hang", "test.hang"),
  gated: addJob("acme gated", "test.gated"),
  strict: addJob("acme strict", "test.strict", { config: '{"n":"not a number"}' }),
  missing: addJob("acme missing", "test.not-registered"),
  misfire: addJob("acme misfire", "test.ok", { interval: 60, next: misfireNext, config: '{"label":"misfire"}' }),
  disabled: addJob("acme disabled", "test.ok", { enabled: 0 }),
  archived: addJob("acme archived", "test.ok", { archived: true }),
  future: addJob("acme future", "test.ok", { next: now + 60 * MIN }),
  unscheduled: addJob("acme unscheduled", "test.ok", { next: null }),
  recovery: addJob("acme recovery", "test.ok", { enabled: 0 }),
};
const R = {
  staleRunning: addRun(J.recovery, "running", "schedule", "old-runner", iso(now - 120 * MIN)),
  staleQueued: addRun(J.recovery, "queued", "schedule", "old-runner", iso(now - 60 * MIN)),
  manualQueued: addRun(J.recovery, "queued", "manual", "old-runner"),
};
// 210 finished runs for one job; history keeps the newest 200 per job.
const PRUNE_JOB = 9999;
const pruneIds: number[] = [];
for (let i = 0; i < 210; i++) pruneIds.push(addRun(PRUNE_JOB, "ok", "schedule", "old-runner"));

const settled = () =>
  (db.prepare("SELECT COUNT(*) AS n FROM job_runs WHERE status IN ('queued','running') AND job_id != ?").get(J.hang) as { n: number }).n === 0;

before(async () => {
  process.env.SCHEDULER_ENABLED = "0";
  startScheduler();
  assert.equal(state("runner_id"), undefined, "SCHEDULER_ENABLED=0 must not start the runner");
  delete process.env.SCHEDULER_ENABLED;

  const origError = console.error;
  console.error = () => {};
  startScheduler();
  for (let i = 0; i < 300 && !(settled() && hangSignal); i++) await new Promise((r) => setTimeout(r, 10));
  console.error = origError;
  assert.ok(settled(), "runs did not settle");
});

after(() => {
  process.emit("SIGTERM");
  rmSync(dataDir, { recursive: true, force: true });
});

// ─── Startup ───

test("startScheduler records its runner id once and ignores a second start", () => {
  const id = state("runner_id");
  assert.ok(id && id.length > 0);
  assert.ok(state("started_at"));
  assert.ok(state("last_tick_at"));
  startScheduler();
  assert.equal(state("runner_id"), id);
});

test("startup recovery orphans other runners' running and scheduled-queued runs", () => {
  const running = runById(R.staleRunning);
  assert.equal(running.status, "orphaned");
  assert.equal(running.error, "runner stopped before completion");
  assert.ok(running.finished_at);
  const queued = runById(R.staleQueued);
  assert.equal(queued.status, "orphaned");
  assert.equal(queued.error, "runner stopped before execution");
});

test("startup recovery keeps queued manual runs and executes them with their config snapshot", () => {
  const manual = runById(R.manualQueued);
  assert.equal(manual.status, "ok");
  assert.equal(manual.summary, "did acme");
  assert.equal(manual.runner_id, state("runner_id"));
  assert.ok(seenConfigs.some((c) => JSON.stringify(c) === '{"label":"manual","size":2}'));
});

// ─── Claiming ───

test("a due job gets one queued run for its stored slot and its next_run_at moves one period ahead", () => {
  const runs = runsFor(J.ok);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].trigger, "schedule");
  assert.equal(runs[0].scheduled_for, iso(okNext));
  assert.equal(jobRow(J.ok).next_run_at, iso(okNext + 60 * MIN));
});

test("job config is the type defaults overlaid with the stored config", () => {
  assert.ok(seenConfigs.some((c) => JSON.stringify(c) === '{"label":"acme","size":1}'));
});

test("disabled, archived, future and unscheduled jobs are not claimed", () => {
  for (const id of [J.disabled, J.archived, J.future, J.unscheduled]) {
    assert.deepEqual(runsFor(id), [], `job ${id}`);
  }
  assert.equal(jobRow(J.future).next_run_at, iso(now + 60 * MIN));
  assert.equal(jobRow(J.unscheduled).next_run_at, null);
});

test("many missed slots collapse into one skipped_misfire record plus one run for the latest slot", () => {
  const runs = runsFor(J.misfire);
  assert.deepEqual(runs.map((r) => r.status), ["skipped_misfire", "ok"]);
  assert.equal(runs[0].scheduled_for, iso(misfireNext));
  assert.equal(runs[0].summary, "Collapsed multiple missed schedule slots");
  const slot = Date.parse(runs[1].scheduled_for!);
  assert.ok(slot > now - MIN && slot <= now, "latest slot is within one period of now");
  assert.equal((slot - misfireNext) % MIN, 0, "slot stays on the interval grid");
  assert.ok(Date.parse(jobRow(J.misfire).next_run_at!) > now, "next run is in the future");
});

// ─── Outcomes ───

test("a successful run records ok, duration, last_success_at and resets failures", () => {
  const [run] = runsFor(J.ok);
  assert.equal(run.status, "ok");
  assert.ok(run.duration_ms !== null && run.duration_ms >= 0);
  const job = jobRow(J.ok);
  assert.equal(job.last_status, "ok");
  assert.ok(job.last_run_at && job.last_success_at);
  assert.equal(job.consecutive_failures, 0);
});

test("a partial run counts as success, resets failures and truncates the summary to 4000 chars", () => {
  const [run] = runsFor(J.partial);
  assert.equal(run.status, "partial");
  assert.equal(run.summary!.length, 4000);
  const job = jobRow(J.partial);
  assert.equal(job.consecutive_failures, 0);
  assert.ok(job.last_success_at);
});

test("a throwing run records error, truncates the message to 2000 chars and bumps consecutive_failures", () => {
  const [run] = runsFor(J.fail);
  assert.equal(run.status, "error");
  assert.equal(run.error!.length, 2000);
  assert.match(run.error!, /^boom y/);
  const job = jobRow(J.fail);
  assert.equal(job.last_status, "error");
  assert.equal(job.consecutive_failures, 3);
  assert.equal(job.last_success_at, null);
});

test("a run past maxRuntimeMs is aborted and recorded as timed_out", () => {
  const [run] = runsFor(J.slow);
  assert.equal(run.status, "timed_out");
  assert.equal(run.error, "Timed out after 30ms");
  assert.equal(slowSignal?.aborted, true, "the job's signal is aborted");
  assert.equal(jobRow(J.slow).consecutive_failures, 1);
});

test("config that fails the type's schema errors the run without calling it", () => {
  const [run] = runsFor(J.strict);
  assert.equal(run.status, "error");
  assert.notEqual(run.summary, "should not run");
  assert.ok(run.error);
});

test("an unregistered job type errors with 'job type unavailable'", () => {
  const [run] = runsFor(J.missing);
  assert.equal(run.status, "error");
  assert.equal(run.error, "job type unavailable");
});

test("a job type whose feature flag is off is skipped, not run, and the job's status is untouched", () => {
  const [run] = runsFor(J.gated);
  assert.equal(run.status, "skipped_disabled");
  assert.match(run.summary!, /Feature "sessions" is off/);
  assert.equal(jobRow(J.gated).last_status, null);
});

test("runFinished fires with the final row for each finished run, and a throwing hook doesn't undo it", () => {
  const byId = new Map(finished.map((f) => [f.id, f.status]));
  assert.equal(byId.get(runsFor(J.ok)[0].id), "ok");
  assert.equal(byId.get(runsFor(J.fail)[0].id), "error");
  assert.equal(byId.get(runsFor(J.slow)[0].id), "timed_out");
  assert.equal(byId.has(runsFor(J.gated)[0].id), false, "skips are not finishes");
});

test("finished runs prune history to the newest 200 per job", () => {
  const remaining = runsFor(PRUNE_JOB).map((r) => r.id);
  assert.equal(remaining.length, 200);
  assert.deepEqual(remaining, pruneIds.slice(10));
});

// ─── Shutdown ───

test("SIGTERM aborts in-flight runs and marks them orphaned", async () => {
  const [before] = runsFor(J.hang);
  assert.equal(before.status, "running");
  process.emit("SIGTERM");
  assert.equal(hangSignal?.aborted, true);
  await new Promise((r) => setTimeout(r, 10));
  const [run] = runsFor(J.hang);
  assert.equal(run.status, "orphaned");
  assert.equal(run.error, "scheduler shutting down");
  assert.equal(jobRow(J.hang).last_status, null, "an orphaned run is not reported as a failure");
});
