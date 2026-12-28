/**
 * In-app jobs loop: expires worker leases, settles parents, posts missed
 * completion messages, and runs `in-process` job types (light work that
 * doesn't need a worker). Started from instrumentation.ts; ticks are no-ops while the `jobs` feature is off.
 */
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { getDb } from "@/lib/db";
import { getWorkspace } from "@/lib/workspaces";
import { jobsEnabled } from "./enabled";
import { getJobType } from "./registry";
import { afterTransition, finishRun, leaseMs, queuedTtlMs, renderContext, sweepJobs } from "./service";
import { appendProgress, claimRuns, expireLeases, expireQueued, heartbeatRun, parseJson } from "./store";
import type { DbRun } from "./types";

declare global {
  var __agentsJobsEngineStarted: boolean | undefined;
}

const active = new Map<number, AbortController>();
let runnerId = "";
let timer: NodeJS.Timeout | null = null;
let ticking = false;
let stopping = false;
let announced = false;

function log(message: string, error?: unknown) {
  if (error === undefined) console.log(`[jobs] ${message}`);
  else console.error(`[jobs] ${message}`, error);
}

function concurrency(): number {
  const n = Number.parseInt(process.env.JOBS_INPROCESS_CONCURRENCY || "2", 10);
  return Number.isFinite(n) && n > 0 ? n : 2;
}

/** Expire leases and stale queued runs, and follow up on whatever changed. Also called by the claim endpoint. */
export async function expireAndFollowUp(): Promise<void> {
  const db = getDb();
  for (const change of [...expireLeases(db), ...expireQueued(db, queuedTtlMs())]) {
    if (change.outcome !== "requeued") await afterTransition(change.id);
  }
}

async function executeInProcess(run: DbRun) {
  const db = getDb();
  const controller = new AbortController();
  active.set(run.id, controller);
  let timedOut = false;
  const heartbeat = setInterval(() => {
    const hb = heartbeatRun(db, run.id, runnerId, { leaseMs: leaseMs() });
    if (hb.cancel) controller.abort();
  }, 15_000);
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, run.timeout_ms);
  try {
    const type = getJobType(run.job_type);
    if (!type?.run) throw new Error(`job type ${run.job_type} is not registered on this instance`);
    const input = type.input.parse(parseJson<unknown>(run.input, {}));
    const ws = run.workspace_id ? getWorkspace(run.workspace_id) : null;
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error(timedOut ? `timed out after ${run.timeout_ms}ms` : "cancelled")), { once: true });
    });
    const result = await Promise.race([
      type.run(input, {
        ...renderContext(run, type, ws),
        signal: controller.signal,
        progress: (line, percent) => appendProgress(db, run.id, runnerId, [{ line, percent }]),
        log: (line) => log(`run ${run.id}: ${line}`),
      }),
      aborted,
    ]);
    await finishRun(run.id, runnerId, { status: "ok", result });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = timedOut ? "timed_out" : controller.signal.aborted ? "cancelled" : "error";
    await finishRun(run.id, runnerId, { status, error: message }).catch((e) => log(`run ${run.id} complete failed`, e));
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timeout);
    active.delete(run.id);
  }
}

async function tick() {
  if (ticking || stopping) return;
  ticking = true;
  try {
    if (!jobsEnabled()) return;
    if (!announced) {
      announced = true;
      log(`engine active as ${runnerId}`);
    }
    await expireAndFollowUp();
    await sweepJobs();
    const free = concurrency() - active.size;
    if (free > 0) {
      const runs = claimRuns(getDb(), { runnerId, capabilities: ["in-process"], max: free, leaseMs: leaseMs() });
      for (const run of runs) void executeInProcess(run).catch((error) => log(`run ${run.id} crashed`, error));
    }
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
  for (const [id, controller] of active) {
    controller.abort();
    void finishRun(id, runnerId, { status: "orphaned", error: "app shutting down" }).catch(() => {});
  }
}

export function startJobsEngine() {
  if (globalThis.__agentsJobsEngineStarted) return;
  globalThis.__agentsJobsEngineStarted = true;
  runnerId = `app:${hostname()}-${process.pid}-${randomBytes(4).toString("hex")}`;
  const parsed = Number.parseInt(process.env.JOBS_TICK_MS || "5000", 10);
  const every = Number.isFinite(parsed) && parsed >= 1000 ? parsed : 5000;
  timer = setInterval(() => void tick(), every);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  void tick();
}
