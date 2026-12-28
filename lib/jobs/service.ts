/**
 * Jobs service: the app-side glue between the job-type registry, the `runs`
 * state machine (store.ts), workspaces, and threads. API routes, chat tools,
 * and the in-process engine all go through here.
 */
import { randomUUID } from "node:crypto";
import { getDb, getThread, upsertMessage, type DbThread } from "@/lib/db";
import { nonAdminReadHold } from "@/lib/chat-read-access";
import { workspaceLocalDiskBlock } from "@/lib/workspace-locality";
import { parseCapabilities } from "@/lib/admin";
import { doAction } from "@/lib/plugins/hooks";
import {
  createBlankManagedWorkspace,
  createManagedWorkspace,
  deleteWorkspace,
  getWorkspace,
  touchWorkspace,
  type DbWorkspace,
} from "@/lib/workspaces";
import { existsSync } from "node:fs";
import { canRunJobType, checkMounts, type JobPrincipal } from "./define";
import { parsePreview, sanitizeResult } from "./result";
import { getJobType, getJobTypes } from "./registry";
import {
  aggregateChildren,
  childrenOf,
  completeRefusal,
  completeRun,
  countActiveForUser,
  failHooks,
  countDescendants,
  finishWaitingParent,
  getRun,
  hooksRetryDue,
  insertRun,
  isTerminal,
  markHooksDone,
  noteHooksFailure,
  parseJson,
  pendingHooks,
  pendingNotifications,
  markNotified,
  runLineage,
  settledChildren,
  type CompleteInput,
  type InsertRunInput,
  type ProgressEntry,
} from "./store";
import type {
  DbRun,
  JobChildSpec,
  JobCompleteContext,
  JobRenderContext,
  JobResult,
  JobRunStatus,
  NormalizedJobType,
} from "./types";

export class JobError extends Error {
  status: number;
  issues?: unknown;
  constructor(message: string, status = 400, issues?: unknown) {
    super(message);
    this.status = status;
    this.issues = issues;
  }
}

export function jobErrorResponse(error: unknown): Response {
  if (error instanceof JobError) {
    return Response.json({ error: error.message, ...(error.issues ? { issues: error.issues } : {}) }, { status: error.status });
  }
  console.error("[jobs] request failed", error);
  return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

export type JobUser = JobPrincipal & { userId: number; email: string };

/** Fresh role/profile/capabilities from the users table (session claims can be stale). */
export function getJobUser(userId: number): JobUser | null {
  const row = getDb()
    .prepare("SELECT id, email, role, tool_profile, capabilities FROM users WHERE id = ?")
    .get(userId) as { id: number; email: string; role: string; tool_profile: string | null; capabilities: string | null } | undefined;
  if (!row) return null;
  return {
    userId: row.id,
    email: row.email,
    role: row.role || "member",
    toolProfile: row.tool_profile,
    capabilities: parseCapabilities(row.capabilities),
  };
}

export function maxActivePerUser(): number {
  const n = Number.parseInt(process.env.JOBS_MAX_ACTIVE_PER_USER || "3", 10);
  return Number.isFinite(n) && n > 0 ? n : 3;
}

/** Job types this user may enqueue. */
export function jobTypesForUser(user: JobPrincipal): NormalizedJobType[] {
  return [...getJobTypes().values()].filter((t) => canRunJobType(user, t).ok);
}

export function canUserReadRun(user: JobPrincipal & { userId: number }, run: DbRun): boolean {
  if (user.role === "admin" || run.requested_by === user.userId) return true;
  if (!run.thread_id) return false;
  const thread = getThread(run.thread_id);
  return !!thread && (thread.user_id === user.userId || (thread.shared === 1 && !nonAdminReadHold(thread)));
}

export function canUserCancelRun(user: JobPrincipal & { userId: number }, run: DbRun): boolean {
  return user.role === "admin" || run.requested_by === user.userId;
}

// ─── Enqueue ───

export type EnqueueRequest = {
  userId: number;
  type: string;
  input: unknown;
  title?: string | null;
  threadId?: string | null;
  agentSlug?: string | null;
  trigger?: string;
  priority?: number;
  /** Admin-only: run in this existing workspace. */
  workspaceId?: string | null;
};

function parseInput(type: NormalizedJobType, input: unknown): unknown {
  const parsed = type.input.safeParse(input ?? {});
  if (!parsed.success) throw new JobError(`invalid input for ${type.id}`, 400, parsed.error.issues);
  return parsed.data;
}

function workspaceName(type: NormalizedJobType, title: string | null | undefined, thread: DbThread | null): string {
  return `${type.label}: ${(title || thread?.title || "job").slice(0, 80)}`;
}

function newWorkspace(type: NormalizedJobType, user: JobUser, agentSlug: string | null, name: string, created?: string[]): DbWorkspace {
  const ws = type.workspace.template
    ? createManagedWorkspace({ name, manifestId: type.workspace.template, agentId: agentSlug, createdBy: user.userId })
    : createBlankManagedWorkspace({ name, agentId: agentSlug, createdBy: user.userId });
  created?.push(ws.id);
  if (ws.status !== "ready") throw new JobError(`workspace build failed for ${type.id}`, 500);
  return ws;
}

/** Remove workspaces built for runs that were never recorded. */
function discardWorkspaces(ids: string[]): void {
  for (const id of ids.splice(0)) {
    try {
      deleteWorkspace(id);
    } catch (error) {
      console.error(`[jobs] could not remove unused workspace ${id}`, error);
    }
  }
}

function resolveWorkspaceId(
  type: NormalizedJobType,
  user: JobUser,
  opts: {
    thread: DbThread | null;
    agentSlug: string | null;
    title?: string | null;
    explicit?: string | null;
    inherited?: string | null;
    /** Ids of workspaces built here are pushed, so a caller that fails later can remove them. */
    created?: string[];
  },
): string | null {
  const mode = type.workspace.mode;
  if (mode === "none") return null;
  if (opts.explicit) {
    if (user.role !== "admin") throw new JobError("only admins can pick a workspace", 403);
    const ws = getWorkspace(opts.explicit);
    if (!ws || ws.status !== "ready") throw new JobError("workspace unavailable", 409);
    return ws.id;
  }
  const name = workspaceName(type, opts.title, opts.thread);
  if (mode === "new") return newWorkspace(type, user, opts.agentSlug, name, opts.created).id;
  // mode "thread": the parent's workspace, else the thread's, else a new one bound to the thread.
  if (opts.inherited) return opts.inherited;
  if (opts.thread?.workspace_id) {
    const ws = getWorkspace(opts.thread.workspace_id);
    // A non-admin's chat can sit in a workspace they only run sessions in; their jobs never run there.
    if (ws && ws.status === "ready" && (user.role === "admin" || ws.created_by === user.userId)) return ws.id;
  }
  const ws = newWorkspace(type, user, opts.agentSlug, name, opts.created);
  if (opts.thread) {
    getDb()
      .prepare(
        `UPDATE threads SET workspace_id = ?
         WHERE id = ? AND (workspace_id IS NULL OR workspace_id NOT IN (SELECT id FROM workspaces WHERE status = 'ready'))`,
      )
      .run(ws.id, opts.thread.id);
  }
  return ws.id;
}

type PreparedRun = Omit<InsertRunInput, "parentRunId">;

const envInt = (name: string, fallback: number) => {
  const n = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
/** How many levels of children a top-level run may grow (JOBS_MAX_DEPTH, default 3). */
export const maxChildDepth = () => envInt("JOBS_MAX_DEPTH", 3);
/** Runs a top-level run may spawn in total, across every level (JOBS_MAX_DESCENDANTS, default 50). */
export const maxDescendants = () => envInt("JOBS_MAX_DESCENDANTS", 50);

/**
 * Validate and plan child runs. Every child must be a type the parent declares
 * in `spawns`, one the requester could enqueue directly (canRunJobType), and
 * within the tree's depth and size budget. `parentRunId` null = planned at
 * enqueue, before the parent exists.
 */
function prepareChildren(
  parentType: NormalizedJobType,
  specs: JobChildSpec[],
  user: JobUser,
  base: {
    thread: DbThread | null;
    agentSlug: string | null;
    workspaceId: string | null;
    requestedBy: number;
    priority: number;
    parentRunId: number | null;
    created?: string[];
  },
): PreparedRun[] {
  if (specs.length > 50) throw new JobError(`${parentType.id} asked for ${specs.length} children (max 50)`);
  const lineage = base.parentRunId ? runLineage(getDb(), base.parentRunId) : { rootId: null, depth: 0 };
  if (lineage.depth + 1 > maxChildDepth()) throw new JobError(`${parentType.id} is ${lineage.depth} levels deep; child runs may nest at most ${maxChildDepth()} levels`);
  const existing = lineage.rootId ? countDescendants(getDb(), lineage.rootId) : 0;
  if (existing + specs.length > maxDescendants()) {
    throw new JobError(`this job tree already has ${existing} child runs; ${specs.length} more would pass the cap of ${maxDescendants()}`);
  }
  return specs.map((spec) => {
    const type = getJobType(spec.type);
    if (!type) throw new JobError(`unknown child job type ${spec.type}`, 400);
    if (!parentType.spawns.includes(type.id)) throw new JobError(`${parentType.id} may not queue ${type.id} runs`, 403);
    const allowed = canRunJobType(user, type);
    if (!allowed.ok) throw new JobError(allowed.reason, 403);
    const input = parseInput(type, spec.input);
    const workspaceId = resolveWorkspaceId(type, user, {
      thread: base.thread,
      agentSlug: base.agentSlug,
      title: spec.title,
      inherited: base.workspaceId,
      created: base.created,
    });
    return {
      jobType: type.id,
      title: spec.title?.slice(0, 200) || type.label,
      input,
      executor: type.executor,
      threadId: base.thread?.id ?? null,
      workspaceId,
      requestedBy: base.requestedBy,
      agentSlug: base.agentSlug,
      requires: type.requires,
      priority: base.priority,
      maxAttempts: type.maxAttempts,
      timeoutMs: type.timeoutMs,
      sessionId: type.executor === "claude" ? randomUUID() : null,
    };
  });
}

export function enqueueJob(req: EnqueueRequest): DbRun {
  const user = getJobUser(req.userId);
  if (!user) throw new JobError("unknown user", 401);
  const type = getJobType(req.type);
  if (!type) throw new JobError(`unknown job type ${req.type}`, 404);
  const allowed = canRunJobType(user, type);
  if (!allowed.ok) throw new JobError(allowed.reason, 403);
  if (user.role !== "admin" && countActiveForUser(getDb(), user.userId) >= maxActivePerUser()) {
    throw new JobError(`you already have ${maxActivePerUser()} jobs in flight; wait for one to finish or cancel one`, 429);
  }
  const input = parseInput(type, req.input);

  let thread: DbThread | null = null;
  if (req.threadId) {
    thread = getThread(req.threadId);
    if (!thread) throw new JobError("thread not found", 404);
    if (thread.user_id !== user.userId && user.role !== "admin") throw new JobError("not your thread", 403);
  }
  // Members can't attribute a run to an arbitrary agent; it follows the thread.
  const agentSlug = (user.role === "admin" ? req.agentSlug : null) ?? thread?.agent_id ?? null;
  const title = (req.title || "").trim().slice(0, 200) || null;
  const priority = user.role === "admin" ? Math.max(-100, Math.min(100, Math.trunc(req.priority ?? 0))) : 0;

  // Workspace builds can be slow (repo copies), so they happen outside the insert transaction.
  const created: string[] = [];
  try {
    return enqueuePlanned(type, user, req, { input, thread, agentSlug, title, priority, created });
  } catch (error) {
    discardWorkspaces(created);
    throw error;
  }
}

function enqueuePlanned(
  type: NormalizedJobType,
  user: JobUser,
  req: EnqueueRequest,
  p: { input: unknown; thread: DbThread | null; agentSlug: string | null; title: string | null; priority: number; created: string[] },
): DbRun {
  const { input, thread, agentSlug, title, priority, created } = p;
  const workspaceId = resolveWorkspaceId(type, user, { thread, agentSlug, title, explicit: req.workspaceId ?? null, created });
  let childSpecs: JobChildSpec[];
  try {
    childSpecs = type.children ? type.children(input) : [];
  } catch (error) {
    throw new JobError(`${type.id} could not plan its child runs: ${error instanceof Error ? error.message : String(error)}`);
  }
  const children = childSpecs.length
    ? prepareChildren(type, childSpecs, user, { thread, agentSlug, workspaceId, requestedBy: user.userId, priority, parentRunId: null, created })
    : [];
  const db = getDb();
  return db.transaction(() => {
    const id = insertRun(db, {
      jobType: type.id,
      title: title || type.label,
      input,
      executor: type.executor,
      trigger: req.trigger ?? "api",
      threadId: thread?.id ?? null,
      workspaceId,
      requestedBy: user.userId,
      agentSlug,
      requires: type.requires,
      priority,
      maxAttempts: type.maxAttempts,
      timeoutMs: type.timeoutMs,
      sessionId: type.executor === "claude" ? randomUUID() : null,
      status: children.length ? "waiting_children" : "queued",
    });
    for (const child of children) insertRun(db, { ...child, parentRunId: id, trigger: "child" });
    return getRun(db, id)!;
  })();
}

// ─── Serialization ───

export type JobOutput = { path: string; url: string | null };

/** encodeURIComponent plus the characters it leaves that markdown link syntax treats specially. */
const encodeParam = (v: string) => encodeURIComponent(v).replace(/[()'!*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function fileUrl(run: DbRun, path: string, threadWorkspaceId: string | null | undefined): string | null {
  if (!run.workspace_id) return null;
  if (run.thread_id && threadWorkspaceId === run.workspace_id && path.startsWith("artifacts/")) {
    return `/api/threads/${run.thread_id}/workspace-artifacts?raw=${encodeParam(path)}`;
  }
  return `/api/workspaces/${run.workspace_id}/files?path=${encodeParam(path)}&raw=1`;
}

/**
 * A run as the API and UI see it. `includePrivate` adds the requester/admin-only fields: the input
 * (a member's brief) and the raw result and usage (worker stdout/stderr tails can quote the brief).
 */
export function serializeRun(run: DbRun, opts: { includeLog?: boolean; includePrivate?: boolean } = {}) {
  const type = getJobType(run.job_type);
  const result = parseJson<JobResult | null>(run.result, null);
  const threadWorkspaceId = run.thread_id ? getThread(run.thread_id)?.workspace_id : null;
  const outputs: JobOutput[] = (result?.files ?? []).map((path) => ({ path, url: fileUrl(run, path, threadWorkspaceId) }));
  const artifacts = (result?.artifacts ?? []).map((code) => ({ code, url: `/artifacts/${code}` }));
  const preview = parsePreview(result);
  const progressLog = parseJson<ProgressEntry[]>(run.progress_log, []);
  const start = run.started_at ? Date.parse(run.started_at) : Date.parse(run.created_at);
  const end = run.finished_at ? Date.parse(run.finished_at) : Date.now();
  return {
    id: run.id,
    type: run.job_type,
    label: type?.label ?? run.job_type,
    title: run.title,
    status: run.status,
    live: !isTerminal(run.status),
    executor: run.executor,
    threadId: run.thread_id,
    workspaceId: run.workspace_id,
    parentRunId: run.parent_run_id,
    requestedBy: run.requested_by,
    agentSlug: run.agent_slug,
    requires: parseJson<string[]>(run.requires, []),
    priority: run.priority,
    attempt: run.attempt,
    maxAttempts: run.max_attempts,
    runnerId: run.runner_id,
    cancelRequested: Boolean(run.cancel_requested_at),
    progress: parseJson<ProgressEntry | null>(run.progress, null),
    recentProgress: progressLog.slice(-5),
    ...(opts.includeLog ? { progressLog } : {}),
    ...(opts.includePrivate
      ? { input: parseJson<unknown>(run.input, {}), result, usage: parseJson<unknown>(run.usage, null) }
      : {}),
    summary: result?.summary ?? null,
    outputs,
    artifacts,
    preview,
    error: run.error,
    createdAt: run.created_at,
    startedAt: run.started_at,
    heartbeatAt: run.heartbeat_at,
    finishedAt: run.finished_at,
    elapsedMs: Number.isFinite(start) ? Math.max(0, end - start) : null,
  };
}

// ─── Worker claim payload ───

export function renderContext(run: DbRun, type: NormalizedJobType, ws: DbWorkspace | null): JobRenderContext {
  return {
    runId: run.id,
    attempt: run.attempt,
    threadId: run.thread_id,
    workspaceId: run.workspace_id,
    workspacePath: ws ? (type.jail ? "/work" : ws.root_path) : null,
    agentSlug: run.agent_slug,
    userId: run.requested_by,
    title: run.title,
  };
}

/**
 * Everything a worker needs to execute a claimed run. Returns null (and fails
 * the run) when the run can't be executed: unknown type, bad input, workspace gone.
 */
export function buildClaimPayload(run: DbRun) {
  const fail = (error: string) => {
    completeRun(getDb(), run.id, run.runner_id, { status: "error", error });
    void afterTransition(run.id);
    return null;
  };
  const type = getJobType(run.job_type);
  if (!type) return fail(`job type ${run.job_type} is not registered on this instance`);
  let input: unknown;
  try {
    input = parseInput(type, parseJson<unknown>(run.input, {}));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  let ws: DbWorkspace | null = null;
  if (run.workspace_id) {
    ws = getWorkspace(run.workspace_id);
    if (!ws || ws.status !== "ready") return fail("workspace unavailable (archived or deleted)");
    const block = workspaceLocalDiskBlock(ws);
    if (block) return fail(block.message);
    touchWorkspace(ws.id);
  }
  const ctx = renderContext(run, type, ws);
  if (type.prepare) {
    try {
      type.prepare(input, { ...ctx, workspaceRoot: ws?.root_path ?? null });
    } catch (error) {
      return fail(`preparing ${type.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let mounts: Array<{ source: string; target: string }> = [];
  try {
    mounts = type.jail && type.mounts ? checkMounts(type.mounts()) : [];
    const missing = mounts.find((m) => !existsSync(m.source));
    if (missing) throw new Error(`${missing.source} does not exist`);
  } catch (error) {
    return fail(`mounts for ${type.id} are invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  let prompt: string | null = null;
  let command: string[] | null = null;
  try {
    if (type.executor === "claude") prompt = type.prompt!(input, ctx);
    if (type.executor === "exec") command = type.command!(input, ctx).map(String);
  } catch (error) {
    return fail(`rendering ${type.id} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    run: serializeRun(run),
    id: run.id,
    type: type.id,
    executor: type.executor,
    attempt: run.attempt,
    maxAttempts: run.max_attempts,
    input,
    prompt,
    command,
    model: type.model,
    effort: type.effort ?? null,
    sessionId: run.session_id,
    resume: run.attempt > 1 && type.executor === "claude",
    timeoutMs: run.timeout_ms,
    jail: type.jail ? { cpu: type.cpu, mem: type.mem, gpu: type.gpu, mounts } : null,
    workspace: ws ? { id: ws.id, rootPath: ws.root_path } : null,
    env: type.env,
    leaseMs: leaseMs(),
  };
}

export type ClaimPayload = NonNullable<ReturnType<typeof buildClaimPayload>>;

/** How long a run may sit queued before it fails (JOBS_QUEUED_TTL_MS, default 24 h; 0 = never). */
export function queuedTtlMs(): number {
  const n = Number.parseInt(process.env.JOBS_QUEUED_TTL_MS ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : 24 * 3_600_000;
}

export function leaseMs(): number {
  const n = Number.parseInt(process.env.JOBS_LEASE_MS || "90000", 10);
  return Number.isFinite(n) && n >= 10_000 ? n : 90_000;
}

// ─── Completion ───

export type WorkerCompleteBody = {
  status: CompleteInput["status"];
  result?: unknown;
  error?: string | null;
  usage?: unknown;
};

const WORKER_STATUSES = new Set(["ok", "error", "timed_out", "cancelled", "orphaned"]);

/** Record a run's end (runnerId null = the app itself), spawn children, then settle parents and notify. */
export async function finishRun(runId: number, runnerId: string | null, body: WorkerCompleteBody) {
  if (!WORKER_STATUSES.has(body.status)) throw new JobError(`invalid status ${String(body.status)}`);
  const run = getRun(getDb(), runId);
  if (!run) throw new JobError("run not found", 404);
  // Read-only lease check first, so a stale worker can't make child workspaces.
  const refused = completeRefusal(getDb(), runId, runnerId);
  if (refused) throw new JobError(refused, 409);
  const type = getJobType(run.job_type);
  const result = sanitizeResult(body.result);
  let children: PreparedRun[] | undefined;
  let status = body.status;
  let error = body.error ?? null;
  const created: string[] = [];
  // A pending cancel wins over fan-out (completeRun applies the same rule).
  if (status === "ok" && result?.children?.length && run.cancel_requested_at) status = "cancelled";
  if (status === "ok" && result?.children?.length) {
    try {
      const user = run.requested_by ? getJobUser(run.requested_by) : null;
      if (!user || !type) throw new JobError("requester or job type no longer exists");
      children = prepareChildren(type, result.children, user, {
        thread: run.thread_id ? getThread(run.thread_id) : null,
        agentSlug: run.agent_slug,
        workspaceId: run.workspace_id,
        requestedBy: user.userId,
        priority: run.priority,
        parentRunId: run.id,
        created,
      });
    } catch (e) {
      discardWorkspaces(created);
      status = "error";
      error = `could not enqueue child runs: ${e instanceof Error ? e.message : String(e)}`;
      children = undefined;
    }
  }
  const outcome = completeRun(getDb(), runId, runnerId, { status, result, error, usage: body.usage, children, hooks: Boolean(type?.onComplete) });
  if (!outcome.ok || outcome.outcome !== "waiting_children") discardWorkspaces(created);
  if (!outcome.ok) throw new JobError(outcome.reason, 409);
  await afterTransition(runId);
  return outcome;
}

function completeContext(run: DbRun, type: NormalizedJobType, status: JobRunStatus, children: DbRun[]): JobCompleteContext {
  const ws = run.workspace_id ? getWorkspace(run.workspace_id) : null;
  return {
    ...renderContext(run, type, ws),
    status,
    children: children.map((c) => ({
      id: c.id,
      type: c.job_type,
      title: c.title,
      input: parseJson<unknown>(c.input, {}),
      status: c.status,
      result: parseJson<JobResult | null>(c.result, null),
      error: c.error,
      trigger: c.trigger,
    })),
  };
}

/** How many times a failing onComplete is tried before the run ends as error (JOBS_HOOK_ATTEMPTS, default 4). */
export const hookAttempts = () => envInt("JOBS_HOOK_ATTEMPTS", 4);
/** Delay before the first onComplete retry, doubling each time (JOBS_HOOK_RETRY_MS, default 30s). */
const hookRetryMs = () => envInt("JOBS_HOOK_RETRY_MS", 30_000);

type HookOutcome = { ok: true; result: JobResult } | { ok: false; error: string };

async function runOnComplete(run: DbRun, status: JobRunStatus, result: JobResult, children: DbRun[]): Promise<HookOutcome> {
  const type = getJobType(run.job_type);
  if (!type?.onComplete) return { ok: true, result };
  try {
    const next = await type.onComplete(result, completeContext(run, type, status, children));
    return { ok: true, result: sanitizeResult(next ?? result) ?? result };
  } catch (error) {
    console.error(`[jobs] onComplete for run ${run.id} failed`, error);
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const hookFailureText = (attempts: number, error: string) =>
  `the job finished, but its completion step failed ${attempts} time${attempts === 1 ? "" : "s"}: ${error.slice(0, 1000)}`;

const hooking = new Set<number>();

/**
 * Run an ok leaf run's onComplete and set hooks_done_at. Re-run from sweepJobs after a
 * crash, so onComplete must be idempotent. Returns the run once its hooks are done
 * (it may have ended as error after the last failed attempt), null while a retry is pending.
 */
async function completeHooks(runId: number): Promise<DbRun | null> {
  const db = getDb();
  const run = getRun(db, runId);
  if (!run || run.status !== "ok" || run.hooks_done_at) return run;
  if (hooking.has(runId) || !hooksRetryDue(run, hookRetryMs())) return null;
  hooking.add(runId);
  try {
    const hook = await runOnComplete(run, run.status, parseJson<JobResult>(run.result, {}), childrenOf(db, run.id));
    if (hook.ok) {
      markHooksDone(db, run.id, hook.result);
    } else {
      const attempts = noteHooksFailure(db, run.id, hook.error);
      if (attempts < hookAttempts()) return null;
      failHooks(db, run.id, hookFailureText(attempts, hook.error));
    }
    return getRun(db, runId);
  } finally {
    hooking.delete(runId);
  }
}

const settling = new Set<number>();
const AFTER_TRIGGER = "after";

/** Queue the parent type's afterChildren step once. True when a step was queued (the parent keeps waiting). */
async function queueAfterChildren(parent: DbRun, children: DbRun[]): Promise<boolean> {
  const type = getJobType(parent.job_type);
  if (!type?.afterChildren || parent.cancel_requested_at || children.some((c) => c.trigger === AFTER_TRIGGER)) return false;
  let spec: JobChildSpec | null | void = null;
  try {
    const input = parseJson<unknown>(parent.input, {});
    spec = await type.afterChildren(input, completeContext(parent, type, "waiting_children", children));
  } catch (error) {
    console.error(`[jobs] afterChildren for run ${parent.id} failed`, error);
    return false;
  }
  if (!spec) return false;
  const user = parent.requested_by ? getJobUser(parent.requested_by) : null;
  if (!user) return false;
  let prepared: PreparedRun[];
  try {
    prepared = prepareChildren(type, [spec], user, {
      thread: parent.thread_id ? getThread(parent.thread_id) : null,
      agentSlug: parent.agent_slug,
      workspaceId: parent.workspace_id,
      requestedBy: user.userId,
      priority: parent.priority,
      parentRunId: parent.id,
    });
  } catch (error) {
    console.error(`[jobs] afterChildren step for run ${parent.id} is invalid`, error);
    return false;
  }
  const db = getDb();
  return db.transaction(() => {
    const row = getRun(db, parent.id);
    if (row?.status !== "waiting_children" || row.cancel_requested_at) return false;
    if (childrenOf(db, parent.id).some((c) => c.trigger === AFTER_TRIGGER)) return false;
    insertRun(db, { ...prepared[0], parentRunId: parent.id, trigger: AFTER_TRIGGER });
    return true;
  })();
}

/** Finish a waiting parent once all its children are terminal. */
export async function settleParent(parentId: number): Promise<void> {
  if (settling.has(parentId)) return;
  settling.add(parentId);
  try {
    const db = getDb();
    const children = settledChildren(db, parentId);
    if (!children) return;
    const parent = getRun(db, parentId)!;
    if (await queueAfterChildren(parent, children)) return;
    const agg = aggregateChildren(parseJson<JobResult | null>(parent.result, null), children);
    // With a fan-in step, the parent takes that step's outcome; failed siblings stay listed in childRuns.
    const after = children.find((c) => c.trigger === AFTER_TRIGGER);
    if (after) {
      agg.status = after.status === "ok" ? "ok" : "error";
      agg.error = after.status === "ok" ? null : `${after.title || after.job_type} ${after.status}${after.error ? `: ${after.error.slice(0, 500)}` : ""}`;
    }
    if (!hooksRetryDue(parent, hookRetryMs())) return;
    const hook = await runOnComplete(parent, agg.status, agg.result, children);
    let finish: { status: "ok" | "error"; result: JobResult; error: string | null };
    if (hook.ok) {
      finish = { status: agg.status, result: hook.result, error: agg.error };
    } else {
      // The parent keeps waiting until a retry succeeds or the attempts run out.
      const attempts = noteHooksFailure(db, parentId, hook.error);
      if (attempts < hookAttempts()) return;
      finish = { status: "error", result: agg.result, error: [agg.error, hookFailureText(attempts, hook.error)].filter(Boolean).join("; ") };
    }
    const finished = finishWaitingParent(db, parentId, finish);
    if (!finished) return;
    await afterTerminal(finished);
  } finally {
    settling.delete(parentId);
  }
}

async function afterTerminal(run: DbRun) {
  try {
    doAction("jobs:runFinished", run);
  } catch (error) {
    console.error(`[jobs] runFinished hook failed for ${run.id}`, error);
  }
  if (run.parent_run_id) await settleParent(run.parent_run_id);
  else notifyThread(run);
}

/** Follow-up after any state change: onComplete, parent settlement, completion message. */
export async function afterTransition(runId: number): Promise<void> {
  const run = getRun(getDb(), runId);
  if (!run) return;
  if (run.status === "waiting_children") return settleParent(run.id);
  if (!isTerminal(run.status)) return;
  // Hooks first: the completion message and parent settlement wait until they're done.
  const done = await completeHooks(run.id);
  if (done) await afterTerminal(done);
}

const STATUS_WORDS: Record<string, string> = {
  ok: "finished",
  error: "failed",
  timed_out: "timed out",
  cancelled: "was cancelled",
  orphaned: "was lost (its worker went away)",
};

/** Escape markdown metacharacters in worker- or user-supplied text placed into app-written markdown. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()<>#+!|~]/g, (c) => `\\${c}`).replace(/\r?\n/g, " ");
}

export function completionText(run: DbRun): string {
  const s = serializeRun(run);
  const name = escapeMarkdown(run.title || s.label);
  const lines = [`**${name}** ${STATUS_WORDS[run.status] ?? run.status}.`];
  if (s.summary) lines.push(s.summary);
  if (run.status !== "ok" && run.status !== "cancelled" && run.error) lines.push(`Error: ${escapeMarkdown(run.error.slice(0, 600))}`);
  // Link targets are app-built (fileUrl encodes the path; codes are [A-Za-z0-9_-]); labels are escaped.
  const links = [
    ...s.outputs.map((o) => (o.url ? `- [${escapeMarkdown(o.path)}](${o.url})` : `- ${escapeMarkdown(o.path)}`)),
    ...s.artifacts.map((a) => `- [${escapeMarkdown(a.code)}](${a.url})`),
  ];
  if (links.length) lines.push(`Outputs:\n${links.slice(0, 30).join("\n")}`);
  return lines.join("\n\n");
}

/** Post the completion message into the run's thread (exactly once). */
export function notifyThread(run: DbRun): void {
  if (run.parent_run_id || !run.thread_id || !isTerminal(run.status)) return;
  const db = getDb();
  if (!getThread(run.thread_id)) {
    markNotified(db, run.id);
    return;
  }
  if (!markNotified(db, run.id)) return;
  try {
    upsertMessage({
      id: `job-${run.id}-result`,
      threadId: run.thread_id,
      role: "assistant",
      parts: [
        { type: "text", text: completionText(run) },
        { type: "data-job", data: { runId: run.id, type: run.job_type, title: run.title, status: run.status } },
      ],
    });
    db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), run.thread_id);
  } catch (error) {
    db.prepare("UPDATE runs SET notified_at = NULL WHERE id = ?").run(run.id);
    console.error(`[jobs] completion message for run ${run.id} failed`, error);
  }
}

/** Catch-up sweep: finish hooks, settle parents, and post messages a crash may have skipped. */
export async function sweepJobs(): Promise<void> {
  const db = getDb();
  for (const { id } of pendingHooks(db)) await afterTransition(id);
  const waiting = db.prepare("SELECT id FROM runs WHERE status = 'waiting_children' ORDER BY id LIMIT 50").all() as Array<{ id: number }>;
  for (const { id } of waiting) await settleParent(id);
  for (const run of pendingNotifications(db)) notifyThread(run);
}
