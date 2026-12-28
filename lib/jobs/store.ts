/**
 * Durable job queue state machine over the `runs` table.
 *
 * Self-contained on purpose (takes the db handle, imports only types) so the
 * state machine is testable on a throwaway SQLite file without the app.
 *
 *   queued ──claim──▶ running ──complete──▶ ok | error | timed_out | cancelled
 *     ▲                 │  │                  
 *     └─lease expired / │  └─complete with children──▶ waiting_children ──all children done──▶ ok | error
 *       worker stopped  │
 *       (attempts left) └─lease expired, no attempts left──▶ orphaned
 */
import type Database from "better-sqlite3";
import type { DbRun, JobExecutor, JobResult, JobRunStatus } from "./types";

type DB = Database.Database;

export const TERMINAL_STATUSES: readonly JobRunStatus[] = ["ok", "error", "timed_out", "cancelled", "orphaned"];
export const PROGRESS_LOG_MAX = 50;
const PROGRESS_LINE_MAX = 300;

export function isTerminal(status: string): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function ensureJobsSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_type TEXT NOT NULL,
      title TEXT,
      input TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'queued',
      trigger TEXT NOT NULL DEFAULT 'api',
      executor TEXT NOT NULL,
      thread_id TEXT,
      workspace_id TEXT,
      parent_run_id INTEGER REFERENCES runs(id) ON DELETE CASCADE,
      requested_by INTEGER,
      agent_slug TEXT,
      requires TEXT NOT NULL DEFAULT '[]',
      priority INTEGER NOT NULL DEFAULT 0,
      attempt INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 1,
      timeout_ms INTEGER NOT NULL DEFAULT 1800000,
      session_id TEXT,
      runner_id TEXT,
      lease_expires_at TEXT,
      heartbeat_at TEXT,
      cancel_requested_at TEXT,
      progress TEXT,
      progress_log TEXT NOT NULL DEFAULT '[]',
      result TEXT,
      error TEXT,
      usage TEXT,
      notified_at TEXT,
      hooks_done_at TEXT,
      hooks_attempts INTEGER NOT NULL DEFAULT 0,
      hooks_error TEXT,
      created_at TEXT NOT NULL,
      claimed_at TEXT,
      started_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runs_queue ON runs(status, priority DESC, id);
    CREATE INDEX IF NOT EXISTS idx_runs_thread ON runs(thread_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_user ON runs(requested_by, id DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_run_id);
  `);
  const cols = new Set((db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>).map((c) => c.name));
  if (!cols.has("hooks_done_at")) {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE runs ADD COLUMN hooks_done_at TEXT;
        ALTER TABLE runs ADD COLUMN hooks_attempts INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE runs ADD COLUMN hooks_error TEXT;
      `);
      // Runs that finished before the column existed already had their hooks run (or lost).
      db.exec(`UPDATE runs SET hooks_done_at = COALESCE(finished_at, updated_at) WHERE status IN ('ok','error','timed_out','cancelled','orphaned')`);
    })();
  }
}

function nowIso(now?: Date): string {
  return (now ?? new Date()).toISOString();
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function getRun(db: DB, id: number): DbRun | null {
  return (db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as DbRun | undefined) ?? null;
}

export type InsertRunInput = {
  jobType: string;
  title?: string | null;
  input: unknown;
  executor: JobExecutor;
  trigger?: string;
  threadId?: string | null;
  workspaceId?: string | null;
  parentRunId?: number | null;
  requestedBy?: number | null;
  agentSlug?: string | null;
  requires?: string[];
  priority?: number;
  maxAttempts?: number;
  timeoutMs?: number;
  sessionId?: string | null;
  status?: "queued" | "waiting_children";
};

export function insertRun(db: DB, data: InsertRunInput, now?: Date): number {
  const stamp = nowIso(now);
  const result = db
    .prepare(
      `INSERT INTO runs
        (job_type, title, input, status, trigger, executor, thread_id, workspace_id,
         parent_run_id, requested_by, agent_slug, requires, priority, max_attempts,
         timeout_ms, session_id, created_at, updated_at, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      data.jobType,
      data.title ?? null,
      JSON.stringify(data.input ?? {}),
      data.status ?? "queued",
      data.trigger ?? "api",
      data.executor,
      data.threadId ?? null,
      data.workspaceId ?? null,
      data.parentRunId ?? null,
      data.requestedBy ?? null,
      data.agentSlug ?? null,
      JSON.stringify([...new Set(data.requires ?? [])]),
      data.priority ?? 0,
      Math.max(1, data.maxAttempts ?? 1),
      Math.max(1000, data.timeoutMs ?? 1_800_000),
      data.sessionId ?? null,
      stamp,
      stamp,
      data.status === "waiting_children" ? stamp : null,
    );
  return Number(result.lastInsertRowid);
}

export type ClaimOptions = {
  runnerId: string;
  capabilities: string[];
  max: number;
  leaseMs: number;
  now?: Date;
};

/** Atomically lease up to `max` queued runs whose requirements the caller satisfies. */
export function claimRuns(db: DB, opts: ClaimOptions): DbRun[] {
  if (opts.max <= 0) return [];
  const caps = new Set(opts.capabilities);
  const stamp = nowIso(opts.now);
  const lease = new Date((opts.now ?? new Date()).getTime() + opts.leaseMs).toISOString();
  const claimed: DbRun[] = [];
  db.transaction(() => {
    const candidates = db
      .prepare("SELECT * FROM runs WHERE status = 'queued' ORDER BY priority DESC, id LIMIT 500")
      .all() as DbRun[];
    const update = db.prepare(
      `UPDATE runs SET status = 'running', runner_id = ?, attempt = attempt + 1,
         claimed_at = ?, started_at = COALESCE(started_at, ?), heartbeat_at = ?,
         lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND status = 'queued'`,
    );
    for (const row of candidates) {
      if (claimed.length >= opts.max) break;
      const requires = parseJson<string[]>(row.requires, []);
      if (!requires.every((cap) => caps.has(cap))) continue;
      if (update.run(opts.runnerId, stamp, stamp, stamp, lease, stamp, row.id).changes === 1) {
        claimed.push(getRun(db, row.id)!);
      }
    }
  })();
  return claimed;
}

export type ProgressEntry = { at: string; line: string; percent?: number };

function normalizeProgress(input: string | { line: string; percent?: number }, at: string): ProgressEntry | null {
  const raw = typeof input === "string" ? { line: input } : input;
  let line = String(raw?.line ?? "").replace(/\s+/g, " ").trim();
  if (!line) return null;
  let percent = typeof raw.percent === "number" && Number.isFinite(raw.percent) ? raw.percent : undefined;
  const match = percent === undefined ? line.match(/^(\d{1,3}(?:\.\d+)?)%\s*(.*)$/) : null;
  if (match) {
    percent = Number(match[1]);
    line = match[2] || line;
  }
  if (line.length > PROGRESS_LINE_MAX) line = `${line.slice(0, PROGRESS_LINE_MAX - 1)}…`;
  const entry: ProgressEntry = { at, line };
  if (percent !== undefined) entry.percent = Math.max(0, Math.min(100, percent));
  return entry;
}

function ownsRun(row: DbRun | null, runnerId: string | null): boolean {
  if (!row || row.status !== "running") return false;
  return runnerId === null || row.runner_id === runnerId;
}

/** Read-only: why `runnerId` may not complete run `id` (null = it may). Same rule completeRun applies. */
export function completeRefusal(db: DB, id: number, runnerId: string | null): string | null {
  const row = getRun(db, id);
  if (!row) return "run not found";
  return ownsRun(row, runnerId) ? null : `run is ${row.status}${row.status === "running" ? " on another runner" : ""}`;
}

/** Append milestone lines to the bounded progress log. runnerId null = the app itself. */
export function appendProgress(
  db: DB,
  id: number,
  runnerId: string | null,
  lines: Array<string | { line: string; percent?: number }>,
  now?: Date,
): boolean {
  const row = getRun(db, id);
  if (!row || !ownsRun(row, runnerId)) return false;
  const stamp = nowIso(now);
  const entries = lines.map((l) => normalizeProgress(l, stamp)).filter((e): e is ProgressEntry => !!e);
  if (entries.length === 0) return true;
  const log = parseJson<ProgressEntry[]>(row.progress_log, []);
  const merged = [...log, ...entries].slice(-PROGRESS_LOG_MAX);
  db.prepare("UPDATE runs SET progress_log = ?, progress = ?, updated_at = ? WHERE id = ?").run(
    JSON.stringify(merged),
    JSON.stringify(merged[merged.length - 1]),
    stamp,
    id,
  );
  return true;
}

export type HeartbeatResult = { ok: boolean; cancel: boolean; status: JobRunStatus | null };

/** Extend the lease. `cancel` tells the worker to stop (cancel requested, or the run is no longer its own). */
export function heartbeatRun(
  db: DB,
  id: number,
  runnerId: string | null,
  opts: { leaseMs: number; progress?: Array<string | { line: string; percent?: number }>; now?: Date },
): HeartbeatResult {
  const row = getRun(db, id);
  if (!row || !ownsRun(row, runnerId)) return { ok: false, cancel: true, status: row?.status ?? null };
  const now = opts.now ?? new Date();
  db.prepare("UPDATE runs SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?").run(
    now.toISOString(),
    new Date(now.getTime() + opts.leaseMs).toISOString(),
    now.toISOString(),
    id,
  );
  if (opts.progress?.length) appendProgress(db, id, runnerId, opts.progress, now);
  return { ok: true, cancel: Boolean(row.cancel_requested_at), status: row.status };
}

export type CompleteInput = {
  status: "ok" | "error" | "timed_out" | "cancelled" | "orphaned";
  result?: JobResult | null;
  error?: string | null;
  usage?: unknown;
  /** Already-validated child runs to enqueue under this run. */
  children?: Array<Omit<InsertRunInput, "parentRunId">>;
  /** The run's type has an onComplete still to run: an ok finish leaves hooks_done_at unset. */
  hooks?: boolean;
};

export type CompleteOutcome =
  | { ok: false; reason: string }
  | { ok: true; run: DbRun; outcome: "finished" | "requeued" | "waiting_children" };

/** Record a run's end. runnerId null = the app (in-process executor or admin). */
export function completeRun(db: DB, id: number, runnerId: string | null, input: CompleteInput, now?: Date): CompleteOutcome {
  const stamp = nowIso(now);
  return db.transaction((): CompleteOutcome => {
    const refused = completeRefusal(db, id, runnerId);
    if (refused) return { ok: false, reason: refused };
    const row = getRun(db, id)!;
    let status: JobRunStatus = input.status;
    // A pending cancel wins over failure, and over an ok that would fan out (no children after a cancel).
    if (row.cancel_requested_at && (status !== "ok" || input.children?.length)) status = "cancelled";
    const result = input.result ? JSON.stringify(input.result) : null;
    const usage = input.usage === undefined || input.usage === null ? row.usage : JSON.stringify(input.usage);
    const error = input.error ? String(input.error).slice(0, 4000) : null;

    if (status === "orphaned" && row.attempt < row.max_attempts) {
      db.prepare(
        `UPDATE runs SET status = 'queued', runner_id = NULL, lease_expires_at = NULL,
           error = ?, usage = ?, updated_at = ? WHERE id = ?`,
      ).run(error || "worker stopped; requeued", usage, stamp, id);
      return { ok: true, run: getRun(db, id)!, outcome: "requeued" };
    }

    if (status === "ok" && input.children?.length) {
      db.prepare(
        `UPDATE runs SET status = 'waiting_children', runner_id = NULL, lease_expires_at = NULL,
           result = ?, usage = ?, error = NULL, updated_at = ? WHERE id = ?`,
      ).run(result, usage, stamp, id);
      for (const child of input.children) {
        insertRun(db, { ...child, parentRunId: id, trigger: "child" }, now);
      }
      return { ok: true, run: getRun(db, id)!, outcome: "waiting_children" };
    }

    const hooksDone = status === "ok" && input.hooks ? null : stamp;
    db.prepare(
      `UPDATE runs SET status = ?, finished_at = ?, lease_expires_at = NULL,
         result = ?, error = ?, usage = ?, hooks_done_at = ?, updated_at = ? WHERE id = ?`,
    ).run(status, stamp, result, error, usage, hooksDone, stamp, id);
    return { ok: true, run: getRun(db, id)!, outcome: "finished" };
  })();
}

export function childrenOf(db: DB, parentId: number): DbRun[] {
  return db.prepare("SELECT * FROM runs WHERE parent_run_id = ? ORDER BY id").all(parentId) as DbRun[];
}

/** Children of a waiting parent once every one of them is terminal with its hooks done; null while any is not. */
export function settledChildren(db: DB, parentId: number): DbRun[] | null {
  const parent = getRun(db, parentId);
  if (!parent || parent.status !== "waiting_children") return null;
  const children = childrenOf(db, parentId);
  if (children.some((c) => !isTerminal(c.status) || hooksPending(c))) return null;
  return children;
}

/** Default parent outcome: ok when every child is ok. */
export function aggregateChildren(parentResult: JobResult | null, children: DbRun[]): { status: "ok" | "error"; result: JobResult; error: string | null } {
  const failed = children.filter((c) => c.status !== "ok");
  const files = new Set(parentResult?.files ?? []);
  const artifacts = new Set(parentResult?.artifacts ?? []);
  for (const child of children) {
    const r = parseJson<JobResult | null>(child.result, null);
    r?.files?.forEach((f) => files.add(f));
    r?.artifacts?.forEach((a) => artifacts.add(a));
  }
  const childSummaries = children.map((c) => ({
    id: c.id,
    type: c.job_type,
    title: c.title,
    status: c.status,
    summary: parseJson<JobResult | null>(c.result, null)?.summary ?? null,
  }));
  const { children: _spawned, ...rest } = parentResult ?? {};
  void _spawned;
  return {
    status: failed.length ? "error" : "ok",
    result: {
      ...rest,
      summary: parentResult?.summary ?? `${children.length - failed.length} of ${children.length} child runs finished ok`,
      files: [...files],
      artifacts: [...artifacts],
      childRuns: childSummaries,
    },
    error: failed.length ? `${failed.length} of ${children.length} child runs did not finish ok` : null,
  };
}

/** Finish a parent that was waiting on children (its onComplete has already run, or was given up on). */
export function finishWaitingParent(
  db: DB,
  parentId: number,
  input: { status: "ok" | "error"; result: JobResult; error: string | null },
  now?: Date,
): DbRun | null {
  const stamp = nowIso(now);
  const changed = db
    .prepare(
      `UPDATE runs SET status = ?, result = ?, error = ?, finished_at = ?, updated_at = ?, hooks_done_at = ?
       WHERE id = ? AND status = 'waiting_children'`,
    )
    .run(input.status, JSON.stringify(input.result), input.error, stamp, stamp, stamp, parentId);
  return changed.changes ? getRun(db, parentId) : null;
}

/**
 * Cancel a run and its descendants. Queued/waiting runs end immediately; running
 * ones get cancel_requested_at and stop when their worker next heartbeats.
 */
export function cancelRun(db: DB, id: number, now?: Date): { ok: boolean; status: JobRunStatus | null } {
  const stamp = nowIso(now);
  return db.transaction(() => {
    const row = getRun(db, id);
    if (!row) return { ok: false, status: null };
    if (isTerminal(row.status)) return { ok: false, status: row.status };
    const visit = (runId: number) => {
      const r = getRun(db, runId);
      if (!r || isTerminal(r.status)) return;
      if (r.status === "running") {
        db.prepare("UPDATE runs SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ? WHERE id = ?").run(stamp, stamp, runId);
      } else {
        db.prepare(
          `UPDATE runs SET status = 'cancelled', cancel_requested_at = COALESCE(cancel_requested_at, ?),
             finished_at = ?, runner_id = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
        ).run(stamp, stamp, stamp, runId);
      }
      for (const child of childrenOf(db, runId)) visit(child.id);
    };
    visit(id);
    return { ok: true, status: getRun(db, id)!.status };
  })();
}

export type LeaseOutcome = { id: number; parentRunId: number | null; outcome: "requeued" | "orphaned" | "cancelled" | "expired" };

/** Requeue (attempts left) or orphan running runs whose lease ran out. */
export function expireLeases(db: DB, now?: Date): LeaseOutcome[] {
  const stamp = nowIso(now);
  const out: LeaseOutcome[] = [];
  db.transaction(() => {
    const rows = db
      .prepare("SELECT * FROM runs WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?")
      .all(stamp) as DbRun[];
    for (const row of rows) {
      if (row.cancel_requested_at) {
        db.prepare(
          `UPDATE runs SET status = 'cancelled', finished_at = ?, lease_expires_at = NULL, updated_at = ?
           WHERE id = ? AND status = 'running'`,
        ).run(stamp, stamp, row.id);
        out.push({ id: row.id, parentRunId: row.parent_run_id, outcome: "cancelled" });
      } else if (row.attempt < row.max_attempts) {
        db.prepare(
          `UPDATE runs SET status = 'queued', runner_id = NULL, lease_expires_at = NULL,
             error = ?, updated_at = ? WHERE id = ? AND status = 'running'`,
        ).run(`lease expired on attempt ${row.attempt}; requeued`, stamp, row.id);
        out.push({ id: row.id, parentRunId: row.parent_run_id, outcome: "requeued" });
      } else {
        db.prepare(
          `UPDATE runs SET status = 'orphaned', finished_at = ?, lease_expires_at = NULL,
             error = ?, updated_at = ? WHERE id = ? AND status = 'running'`,
        ).run(stamp, `lease expired on attempt ${row.attempt} of ${row.max_attempts}`, stamp, row.id);
        out.push({ id: row.id, parentRunId: row.parent_run_id, outcome: "orphaned" });
      }
    }
  })();
  return out;
}

function ageText(ms: number): string {
  return ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.max(1, Math.round(ms / 60_000))}m`;
}

/** Fail runs left queued longer than `maxAgeMs` (no worker with the needed capabilities is running). 0 = never. */
export function expireQueued(db: DB, maxAgeMs: number, now?: Date): LeaseOutcome[] {
  if (!(maxAgeMs > 0)) return [];
  const at = now ?? new Date();
  const stamp = nowIso(at);
  const cutoff = nowIso(new Date(at.getTime() - maxAgeMs));
  const out: LeaseOutcome[] = [];
  db.transaction(() => {
    const rows = db
      .prepare("SELECT id, parent_run_id FROM runs WHERE status = 'queued' AND updated_at < ?")
      .all(cutoff) as Array<{ id: number; parent_run_id: number | null }>;
    for (const row of rows) {
      const changed = db.prepare(
        `UPDATE runs SET status = 'error', finished_at = ?, error = ?, updated_at = ? WHERE id = ? AND status = 'queued'`,
      ).run(stamp, `no worker picked this job up within ${ageText(maxAgeMs)}; is a worker with the right capabilities running?`, stamp, row.id);
      if (changed.changes) out.push({ id: row.id, parentRunId: row.parent_run_id, outcome: "expired" });
    }
  })();
  return out;
}

export type ListRunsFilter = {
  userId?: number | null;
  threadId?: string | null;
  statuses?: string[];
  parentRunId?: number | null;
  topLevelOnly?: boolean;
  limit?: number;
};

export function listRuns(db: DB, filter: ListRunsFilter = {}): DbRun[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.userId !== undefined && filter.userId !== null) {
    where.push("requested_by = ?");
    args.push(filter.userId);
  }
  if (filter.threadId) {
    where.push("thread_id = ?");
    args.push(filter.threadId);
  }
  if (filter.statuses?.length) {
    where.push(`status IN (${filter.statuses.map(() => "?").join(",")})`);
    args.push(...filter.statuses);
  }
  if (filter.parentRunId !== undefined && filter.parentRunId !== null) {
    where.push("parent_run_id = ?");
    args.push(filter.parentRunId);
  } else if (filter.topLevelOnly) {
    where.push("parent_run_id IS NULL");
  }
  const limit = Math.max(1, Math.min(500, filter.limit ?? 50));
  return db
    .prepare(`SELECT * FROM runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`)
    .all(...args, limit) as DbRun[];
}

/** The top of a run's parent chain and how many levels down the run is (root = 0). */
export function runLineage(db: DB, id: number): { rootId: number; depth: number } {
  const rows = db
    .prepare(
      `WITH RECURSIVE up(id, parent_run_id, depth) AS (
         SELECT id, parent_run_id, 0 FROM runs WHERE id = ?
         UNION ALL
         SELECT r.id, r.parent_run_id, up.depth + 1 FROM runs r JOIN up ON r.id = up.parent_run_id WHERE up.depth < 100
       )
       SELECT id, depth FROM up ORDER BY depth DESC LIMIT 1`,
    )
    .get(id) as { id: number; depth: number } | undefined;
  return rows ? { rootId: rows.id, depth: rows.depth } : { rootId: id, depth: 0 };
}

/** Every run below `rootId` (children, grandchildren, …), whatever their status. */
export function countDescendants(db: DB, rootId: number): number {
  const row = db
    .prepare(
      `WITH RECURSIVE down(id, depth) AS (
         SELECT id, 0 FROM runs WHERE parent_run_id = ?
         UNION ALL
         SELECT r.id, down.depth + 1 FROM runs r JOIN down ON r.parent_run_id = down.id WHERE down.depth < 100
       )
       SELECT COUNT(*) AS n FROM down`,
    )
    .get(rootId) as { n: number };
  return row.n;
}

/** Live top-level runs a user has in flight (per-user concurrency limit). */
export function countActiveForUser(db: DB, userId: number): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM runs
       WHERE requested_by = ? AND parent_run_id IS NULL
         AND status IN ('queued','running','waiting_children')`,
    )
    .get(userId) as { n: number };
  return row.n;
}

/** Finished top-level thread runs whose completion message hasn't been posted (an ok run waits for its hooks). */
export function pendingNotifications(db: DB, limit = 20): DbRun[] {
  return db
    .prepare(
      `SELECT * FROM runs
       WHERE parent_run_id IS NULL AND thread_id IS NOT NULL AND notified_at IS NULL
         AND status IN ('ok','error','timed_out','cancelled','orphaned')
         AND (status <> 'ok' OR hooks_done_at IS NOT NULL)
       ORDER BY id LIMIT ?`,
    )
    .all(limit) as DbRun[];
}

// ─── Post-completion hooks (onComplete) ───
//
// A leaf run's onComplete runs after completeRun commits `ok` (with `hooks: true`); hooks_done_at marks it done.
// A waiting parent's onComplete runs before finishWaitingParent, which sets the marker.
// Until the marker is set, the run is not notified and does not settle its parent.

/** An ok run whose onComplete hasn't finished. */
export function hooksPending(run: DbRun): boolean {
  return run.status === "ok" && !run.hooks_done_at;
}

/** Whether a run whose hooks failed `hooks_attempts` times is due another try (backoff doubles from baseMs). */
export function hooksRetryDue(run: DbRun, baseMs: number, now?: Date): boolean {
  if (!run.hooks_attempts) return true;
  const last = Date.parse(run.updated_at);
  return !Number.isFinite(last) || (now ?? new Date()).getTime() >= last + baseMs * 2 ** (run.hooks_attempts - 1);
}

/** Ok runs still waiting for their hooks, oldest first. */
export function pendingHooks(db: DB, limit = 20): DbRun[] {
  return db
    .prepare("SELECT * FROM runs WHERE status = 'ok' AND hooks_done_at IS NULL ORDER BY id LIMIT ?")
    .all(limit) as DbRun[];
}

/** Record that a run's hooks finished, with the result they produced (null = unchanged). True once. */
export function markHooksDone(db: DB, id: number, result: JobResult | null, now?: Date): boolean {
  const stamp = nowIso(now);
  return (
    db
      .prepare(
        `UPDATE runs SET hooks_done_at = ?, hooks_error = NULL, result = COALESCE(?, result), updated_at = ?
         WHERE id = ? AND hooks_done_at IS NULL`,
      )
      .run(stamp, result ? JSON.stringify(result) : null, stamp, id).changes === 1
  );
}

/** Count a failed hooks attempt; returns the attempts so far. */
export function noteHooksFailure(db: DB, id: number, message: string, now?: Date): number {
  const stamp = nowIso(now);
  db.prepare("UPDATE runs SET hooks_attempts = hooks_attempts + 1, hooks_error = ?, updated_at = ? WHERE id = ?").run(
    message.slice(0, 2000),
    stamp,
    id,
  );
  return getRun(db, id)?.hooks_attempts ?? 0;
}

/** Give up on an ok run's hooks: it ends as error with the reason, and counts as done. */
export function failHooks(db: DB, id: number, message: string, now?: Date): DbRun | null {
  const stamp = nowIso(now);
  const changed = db
    .prepare(
      `UPDATE runs SET status = 'error', error = ?, hooks_done_at = ?, updated_at = ?
       WHERE id = ? AND status = 'ok' AND hooks_done_at IS NULL`,
    )
    .run(message.slice(0, 4000), stamp, stamp, id);
  return changed.changes ? getRun(db, id) : null;
}

/** Claim the right to post a run's completion message (true exactly once). */
export function markNotified(db: DB, id: number, now?: Date): boolean {
  return db.prepare("UPDATE runs SET notified_at = ? WHERE id = ? AND notified_at IS NULL").run(nowIso(now), id).changes === 1;
}
