import type { ZodType } from "zod";

/** Where a job's work happens: a worker's `claude -p`, a worker's argv command, or inside the app. */
export type JobExecutor = "claude" | "exec" | "in-process";

/** thread = the thread's workspace (created and bound on first use); new = a fresh one per run; none = scratch dir. */
export type JobWorkspaceMode = "thread" | "new" | "none";

export type JobRunStatus =
  | "queued"
  | "running"
  | "waiting_children"
  | "ok"
  | "error"
  | "timed_out"
  | "cancelled"
  | "orphaned";

export type JobChildSpec = { type: string; input: unknown; title?: string };

/** A read-only bind mount into the jail: absolute host `source` → `target` under /opt/job/. */
export type JobMount = { source: string; target: string };

/** Structured result. Workers merge the job's own result.json into this. */
export type JobResult = {
  summary?: string;
  /** Workspace-relative paths of outputs. */
  files?: string[];
  /** Published artifact short codes. */
  artifacts?: string[];
  data?: unknown;
  /** Child runs to enqueue; the run then waits for them (status waiting_children). */
  children?: JobChildSpec[];
  [key: string]: unknown;
};

export type JobRenderContext = {
  runId: number;
  attempt: number;
  threadId: string | null;
  workspaceId: string | null;
  /** Path of the workspace as the job sees it: "/work" inside the jail, the host path otherwise, null for scratch. */
  workspacePath: string | null;
  agentSlug: string | null;
  userId: number | null;
  title: string | null;
};

export type JobInProcessContext = JobRenderContext & {
  signal: AbortSignal;
  progress(line: string, percent?: number): void;
  log(line: string): void;
};

export type JobPrepareContext = JobRenderContext & {
  /** Host path of the run's workspace (null for workspace mode "none"). */
  workspaceRoot: string | null;
};

export type JobCompleteContext = JobRenderContext & {
  status: JobRunStatus;
  children: Array<{ id: number; type: string; title: string | null; input: unknown; status: JobRunStatus; result: JobResult | null; error: string | null; trigger: string }>;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface JobTypeDefinition<I = any> {
  id: string;
  label: string;
  description?: string;
  /** Leave out of the agent's prompt listing (test/internal types). Still enqueueable. */
  promptHidden?: boolean;
  /** Zod schema for the input; validated at enqueue. */
  input: ZodType<I>;
  /** Worker capabilities required beyond the executor's own (e.g. "render", "gpu"). */
  requires?: string[];
  executor: JobExecutor;
  /** Claude executor model id. Default claude-opus-5-5. */
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  timeoutMs?: number;
  maxAttempts?: number;
  /** Tool profiles allowed to enqueue ("*" = any). Admins always pass. Default ["admin"]. */
  allowedProfiles?: string[];
  /** Run inside worker/jail/jail-run.sh. false = host environment, admin-only types. Default true. */
  jail?: boolean;
  cpu?: string;
  mem?: string;
  gpu?: boolean;
  /** Env var names the worker may inject from its own environment (secrets the job needs). */
  env?: string[];
  /**
   * Host files or folders bind-mounted read-only into the jail (target under /opt/job/),
   * e.g. a plugin's scripts. Resolved app-side; the worker must share the app's filesystem.
   */
  mounts?(): JobMount[];
  /** Job types this type may queue as children (children(), result.json, afterChildren). Default none. */
  spawns?: string[];
  workspace?: { template?: string; mode: JobWorkspaceMode };
  prompt?(input: I, ctx: JobRenderContext): string;
  command?(input: I, ctx: JobRenderContext): string[];
  run?(input: I, ctx: JobInProcessContext): Promise<JobResult>;
  children?(input: I): JobChildSpec[];
  /**
   * Fan-in: once every child is terminal, return one more child run to queue
   * (e.g. a review step after N parallel options). The parent keeps waiting
   * until that run finishes too, and then takes its status. Called once.
   */
  afterChildren?(input: I, ctx: JobCompleteContext): JobChildSpec | null | void | Promise<JobChildSpec | null | void>;
  /**
   * App-side setup run on every claim before the prompt/command is rendered,
   * e.g. copying scripts into the workspace. Throwing fails the run.
   */
  prepare?(input: I, ctx: JobPrepareContext): void;
  onComplete?(result: JobResult, ctx: JobCompleteContext): JobResult | void | Promise<JobResult | void>;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** A job type after defaults are applied. */
export type NormalizedJobType = JobTypeDefinition & {
  requires: string[];
  model: string;
  timeoutMs: number;
  maxAttempts: number;
  allowedProfiles: string[];
  jail: boolean;
  cpu: string;
  mem: string;
  gpu: boolean;
  env: string[];
  spawns: string[];
  workspace: { template?: string; mode: JobWorkspaceMode };
};

export type DbRun = {
  id: number;
  job_type: string;
  title: string | null;
  input: string;
  status: JobRunStatus;
  trigger: string;
  executor: JobExecutor;
  thread_id: string | null;
  workspace_id: string | null;
  parent_run_id: number | null;
  requested_by: number | null;
  agent_slug: string | null;
  requires: string;
  priority: number;
  attempt: number;
  max_attempts: number;
  timeout_ms: number;
  session_id: string | null;
  runner_id: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  cancel_requested_at: string | null;
  progress: string | null;
  progress_log: string;
  result: string | null;
  error: string | null;
  usage: string | null;
  notified_at: string | null;
  hooks_done_at: string | null;
  hooks_attempts: number;
  hooks_error: string | null;
  created_at: string;
  claimed_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
};
