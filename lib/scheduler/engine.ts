import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import {
  getDb,
  type DbJobRun,
  type DbScheduledJob,
  type JobRunStatus,
} from "@/lib/db";
import { doAction } from "@/lib/plugins/hooks";
import { getSchedulerJobType, getSchedulerJobTypes } from "./registry";
import { isFeatureEnabled } from "@/lib/features";
import { estimatePeriodMs, latestDueSlot } from "./schedule";

declare global {
  var __agentsSchedulerStarted: boolean | undefined;
}

const active = new Map<number, AbortController>();
let timer: NodeJS.Timeout | null = null;
let ticking = false;
let stopping = false;
let runnerId = "";

function log(message: string, error?: unknown) {
  if (error === undefined) console.log(`[scheduler] ${message}`);
  else console.error(`[scheduler] ${message}`, error);
}

function setState(key: string, value: string) {
  getDb()
    .prepare(
      `INSERT INTO scheduler_state (key, value)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

function recover() {
  const now = new Date().toISOString();
  const db = getDb();
  db.prepare(
    `UPDATE job_runs
     SET status = 'orphaned', finished_at = ?, error = 'runner stopped before completion'
     WHERE status = 'running' AND (runner_id IS NULL OR runner_id != ?)`,
  ).run(now, runnerId);
  db.prepare(
    `UPDATE job_runs
     SET status = 'orphaned', finished_at = ?, error = 'runner stopped before execution'
     WHERE status = 'queued' AND trigger = 'schedule'
       AND (runner_id IS NULL OR runner_id != ?)`,
  ).run(now, runnerId);
  db.prepare(
    "UPDATE job_runs SET runner_id = NULL WHERE status = 'queued' AND trigger = 'manual'",
  ).run();
}

function claimDue(now: Date) {
  const db = getDb();
  const jobs = db
    .prepare(
      `SELECT * FROM scheduled_jobs
       WHERE enabled = 1 AND archived_at IS NULL
         AND next_run_at IS NOT NULL AND next_run_at <= ?
       ORDER BY next_run_at, id`,
    )
    .all(now.toISOString()) as DbScheduledJob[];

  for (const job of jobs) {
    try {
      const stored = new Date(job.next_run_at!);
      const due = latestDueSlot(job, stored, now);
      const grace = Math.min(
        7_200_000,
        Math.max(120_000, estimatePeriodMs(job, stored) / 2),
      );
      db.transaction(() => {
        const changed = db
          .prepare(
            `UPDATE scheduled_jobs SET next_run_at = ?, updated_at = ?
             WHERE id = ? AND enabled = 1 AND next_run_at = ?`,
          )
          .run(
            due.nextFuture.toISOString(),
            now.toISOString(),
            job.id,
            job.next_run_at,
          );
        if (changed.changes !== 1) return;

        if (now.getTime() - stored.getTime() > grace && due.multiple) {
          db.prepare(
            `INSERT INTO job_runs
              (job_id, job_name, job_type, job_version, config_snapshot,
               trigger, scheduled_for, status, runner_id, finished_at, summary)
             VALUES (?, ?, ?, ?, ?, 'schedule', ?, 'skipped_misfire', ?, ?, ?)`,
          ).run(
            job.id,
            job.name,
            job.job_type,
            job.version,
            job.config,
            stored.toISOString(),
            runnerId,
            now.toISOString(),
            "Collapsed multiple missed schedule slots",
          );
        }

        db.prepare(
          `INSERT INTO job_runs
            (job_id, job_name, job_type, job_version, config_snapshot,
             trigger, scheduled_for, status, runner_id)
           VALUES (?, ?, ?, ?, ?, 'schedule', ?, 'queued', ?)`,
        ).run(
          job.id,
          job.name,
          job.job_type,
          job.version,
          job.config,
          due.fireSlot.toISOString(),
          runnerId,
        );
      })();
    } catch (error) {
      log(`failed to claim job ${job.id}`, error);
    }
  }
}

function finish(
  run: DbJobRun,
  status: Extract<JobRunStatus, "ok" | "partial" | "error" | "timed_out">,
  started: number,
  summary?: string,
  error?: string,
) {
  const db = getDb();
  const now = new Date().toISOString();
  const success = status === "ok" || status === "partial";
  const saved = db.transaction(() => {
    const result = db
      .prepare(
        `UPDATE job_runs
         SET status = ?, finished_at = ?, duration_ms = ?, heartbeat_at = ?,
             summary = ?, error = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(
        status,
        now,
        Date.now() - started,
        now,
        summary?.slice(0, 4000) ?? null,
        error?.slice(0, 2000) ?? null,
        run.id,
      );
    if (!result.changes) return false;

    db.prepare(
      `UPDATE scheduled_jobs SET
         last_run_at = ?,
         last_status = ?,
         last_success_at = CASE WHEN ? THEN ? ELSE last_success_at END,
         consecutive_failures = CASE WHEN ? THEN 0 ELSE consecutive_failures + 1 END,
         updated_at = ?
       WHERE id = ?`,
    ).run(
      now,
      status,
      success ? 1 : 0,
      now,
      success ? 1 : 0,
      now,
      run.job_id,
    );
    return true;
  })();

  if (saved) {
    try {
      doAction(
        "scheduler:runFinished",
        db.prepare("SELECT * FROM job_runs WHERE id = ?").get(run.id),
      );
    } catch (hookError) {
      log(`runFinished hook failed for ${run.id}`, hookError);
    }
  }
}

async function execute(run: DbJobRun) {
  const db = getDb();
  const overlap = db
    .prepare(
      "SELECT id FROM job_runs WHERE job_id = ? AND status = 'running' LIMIT 1",
    )
    .get(run.job_id) as { id: number } | undefined;
  if (overlap) {
    if (run.trigger === "manual") return;
    db.prepare(
      `UPDATE job_runs
       SET status = 'skipped_overlap', finished_at = ?, summary = ?
       WHERE id = ? AND status = 'queued'`,
    ).run(new Date().toISOString(), `Overlaps run ${overlap.id}`, run.id);
    return;
  }

  const feature = getSchedulerJobType(run.job_type)?.feature;
  if (feature && !isFeatureEnabled(feature)) {
    db.prepare(
      `UPDATE job_runs
       SET status = 'skipped_disabled', finished_at = ?, summary = ?
       WHERE id = ? AND status = 'queued'`,
    ).run(new Date().toISOString(), `Feature "${feature}" is off (Settings → Features)`, run.id);
    return;
  }

  const started = Date.now();
  const stamp = new Date(started).toISOString();
  const claimed = db
    .prepare(
      `UPDATE job_runs
       SET status = 'running', runner_id = ?, started_at = ?, heartbeat_at = ?
       WHERE id = ? AND status = 'queued'`,
    )
    .run(runnerId, stamp, stamp, run.id);
  if (!claimed.changes) return;

  const controller = new AbortController();
  active.set(run.id, controller);
  const heartbeat = setInterval(() => {
    db.prepare(
      "UPDATE job_runs SET heartbeat_at = ? WHERE id = ? AND status = 'running'",
    ).run(new Date().toISOString(), run.id);
  }, 30_000);
  let timeout: NodeJS.Timeout | null = null;
  let timedOut = false;

  try {
    const type = getSchedulerJobType(run.job_type);
    if (!type) throw new Error("job type unavailable");
    const raw = JSON.parse(run.config_snapshot || "{}") as object;
    const config = type.configSchema.parse({ ...type.defaults, ...raw });
    const timeoutMs = type.maxRuntimeMs || 600_000;
    const result = await Promise.race([
      type.run(config, {
        signal: controller.signal,
        jobId: run.job_id,
        runId: run.id,
        log: (line) => log(`run ${run.id}: ${line}`),
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error(`Timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
    finish(run, result.status || "ok", started, result.summary);
  } catch (error) {
    finish(
      run,
      timedOut ? "timed_out" : "error",
      started,
      undefined,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    if (timeout) clearTimeout(timeout);
    clearInterval(heartbeat);
    active.delete(run.id);
  }
}

function executeQueued() {
  const parsed = Number.parseInt(
    process.env.SCHEDULER_MAX_CONCURRENT || "2",
    10,
  );
  const max = Number.isFinite(parsed) && parsed > 0 ? parsed : 2;
  const runs = getDb()
    .prepare("SELECT * FROM job_runs WHERE status = 'queued' ORDER BY id LIMIT ?")
    .all(Math.max(0, max - active.size)) as DbJobRun[];
  for (const run of runs) {
    void execute(run)
      .catch((error) => log(`run ${run.id} crashed`, error))
      .finally(pruneHistory);
  }
}

function pruneHistory() {
  getDb()
    .prepare(
      `DELETE FROM job_runs
       WHERE id IN (
         SELECT old.id FROM job_runs old
         WHERE (
           SELECT COUNT(*) FROM job_runs newer
           WHERE newer.job_id = old.job_id AND newer.id > old.id
         ) >= 200
       )`,
    )
    .run();
}

async function tick() {
  if (ticking || stopping) return;
  ticking = true;
  try {
    const now = new Date();
    setState("last_tick_at", now.toISOString());
    claimDue(now);
    executeQueued();
  } catch (error) {
    log("tick failed", error);
  } finally {
    ticking = false;
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  if (timer) clearInterval(timer);
  for (const controller of active.values()) controller.abort();
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE job_runs
       SET status = 'orphaned', finished_at = ?, error = 'scheduler shutting down'
       WHERE status = 'running' AND runner_id = ?`,
    )
    .run(now, runnerId);
}

export function startScheduler() {
  if (
    process.env.SCHEDULER_ENABLED === "0" ||
    globalThis.__agentsSchedulerStarted
  ) {
    return;
  }
  globalThis.__agentsSchedulerStarted = true;
  runnerId = `${hostname()}-${process.pid}-${randomBytes(4).toString("hex")}`;
  const started = new Date().toISOString();
  try {
    getSchedulerJobTypes();
    setState("runner_id", runnerId);
    setState("started_at", started);
    recover();
    timer = setInterval(() => void tick(), 30_000);
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    void tick();
    log(`started as ${runnerId}`);
  } catch (error) {
    globalThis.__agentsSchedulerStarted = false;
    log("failed to start", error);
  }
}
