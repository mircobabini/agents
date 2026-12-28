/**
 * Job type validation, defaults, and access rules. Pure (imports only types)
 * so plugin-supplied types and authz can be unit-tested without the app.
 */
import type { JobTypeDefinition, NormalizedJobType } from "./types";

export const DEFAULT_JOB_MODEL = "claude-opus-5-5";

/** Model for claude-executor types that don't name one (JOBS_DEFAULT_MODEL overrides per install). */
export function defaultJobModel(): string {
  return process.env.JOBS_DEFAULT_MODEL?.trim() || DEFAULT_JOB_MODEL;
}
const ID_RE = /^[a-z0-9][a-z0-9-]*(:[a-z0-9][a-z0-9-]*)+$/;
const CAP_RE = /^[a-z0-9][a-z0-9_-]*$/;
const ENV_RE = /^[A-Z_][A-Z0-9_]*$/;
const EXECUTORS = new Set(["claude", "exec", "in-process"]);
const MODES = new Set(["thread", "new", "none"]);
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
/** Env names a job type may never ask the worker to inject. */
const RESERVED_ENV = /^(JOB_|PATH$|HOME$|LD_|NODE_OPTIONS$|BASH_ENV$|ENV$|CLAUDE_CONFIG_DIR$|CLAUDE_CODE_|ANTHROPIC_|HTTPS?_PROXY$|NO_PROXY$|STRANGER_AGENTS_)/;
/** Where a job type's read-only mounts may land inside the jail (jail-run.sh enforces the same). */
export const MOUNT_TARGET_RE = /^\/opt\/job(\/[A-Za-z0-9._-]+)+$/;

/** Validate a job type and apply defaults. Throws with every problem listed. */
export function normalizeJobType(raw: JobTypeDefinition): NormalizedJobType {
  const problems: string[] = [];
  const t = raw as Partial<JobTypeDefinition>;
  if (!t || typeof t !== "object") throw new Error("job type must be an object");
  if (typeof t.id !== "string" || !ID_RE.test(t.id)) problems.push(`id "${String(t.id)}" must look like "group:name"`);
  if (typeof t.label !== "string" || !t.label.trim()) problems.push("label is required");
  if (!t.input || typeof (t.input as { safeParse?: unknown }).safeParse !== "function") problems.push("input must be a zod schema");
  if (!t.executor || !EXECUTORS.has(t.executor)) problems.push(`executor must be one of ${[...EXECUTORS].join(", ")}`);
  if (t.executor === "claude" && typeof t.prompt !== "function") problems.push("claude executor needs prompt()");
  if (t.executor === "exec" && typeof t.command !== "function") problems.push("exec executor needs command()");
  if (t.executor === "in-process" && typeof t.run !== "function") problems.push("in-process executor needs run()");
  if (t.effort !== undefined && !EFFORTS.has(t.effort)) problems.push(`effort "${t.effort}" is not supported`);
  if (t.requires !== undefined && (!Array.isArray(t.requires) || t.requires.some((c) => typeof c !== "string" || !CAP_RE.test(c)))) {
    problems.push("requires must be a list of lowercase capability names");
  }
  if (t.env !== undefined && (!Array.isArray(t.env) || t.env.some((e) => typeof e !== "string" || !ENV_RE.test(e) || RESERVED_ENV.test(e)))) {
    problems.push("env must list UPPER_CASE names that are not reserved (JOB_*, PATH, HOME, ANTHROPIC_*, proxies…)");
  }
  if (t.allowedProfiles !== undefined && (!Array.isArray(t.allowedProfiles) || t.allowedProfiles.some((p) => typeof p !== "string"))) {
    problems.push("allowedProfiles must be a list of profile names");
  }
  if (t.workspace !== undefined && (!t.workspace || !MODES.has(t.workspace.mode))) problems.push("workspace.mode must be thread, new, or none");
  if (t.timeoutMs !== undefined && (!Number.isFinite(t.timeoutMs) || t.timeoutMs < 1000)) problems.push("timeoutMs must be >= 1000");
  if (t.maxAttempts !== undefined && (!Number.isInteger(t.maxAttempts) || t.maxAttempts < 1 || t.maxAttempts > 10)) problems.push("maxAttempts must be 1..10");
  if (t.spawns !== undefined && (!Array.isArray(t.spawns) || t.spawns.some((c) => typeof c !== "string" || !ID_RE.test(c)))) {
    problems.push("spawns must be a list of job type ids");
  }
  if (t.mounts !== undefined && typeof t.mounts !== "function") problems.push("mounts must be a function returning [{source, target}]");
  for (const hook of ["children", "afterChildren", "prepare", "onComplete"] as const) {
    if (t[hook] !== undefined && typeof t[hook] !== "function") problems.push(`${hook} must be a function`);
  }
  if (t.executor === "in-process" && t.jail === false) problems.push("jail does not apply to in-process types");
  if (problems.length) throw new Error(`invalid job type ${String(t.id)}: ${problems.join("; ")}`);

  const def = raw;
  const executorCap = def.executor === "in-process" ? "in-process" : def.executor;
  return {
    ...def,
    requires: [...new Set([executorCap, ...(def.requires ?? [])])],
    model: def.model || defaultJobModel(),
    timeoutMs: def.timeoutMs ?? 30 * 60_000,
    maxAttempts: def.maxAttempts ?? (def.executor === "claude" ? 2 : 1),
    allowedProfiles: def.allowedProfiles ?? ["admin"],
    jail: def.executor === "in-process" ? false : def.jail !== false,
    cpu: def.cpu || "200%",
    mem: def.mem || "6G",
    gpu: Boolean(def.gpu),
    env: def.env ?? [],
    spawns: def.spawns ?? [],
    workspace: def.workspace ?? { mode: "none" },
  };
}

/** Validate a type's mounts (absolute source with no ":", target under /opt/job/ without ".."). */
export function checkMounts(mounts: Array<{ source: string; target: string }>): Array<{ source: string; target: string }> {
  for (const m of mounts) {
    if (!m || typeof m.source !== "string" || !m.source.startsWith("/") || m.source.includes(":") || m.source.includes("\0")) {
      throw new Error(`mount source ${String(m?.source)} must be an absolute path without ":"`);
    }
    if (typeof m.target !== "string" || !MOUNT_TARGET_RE.test(m.target) || m.target.split("/").includes("..")) {
      throw new Error(`mount target ${String(m?.target)} must be under /opt/job/`);
    }
  }
  return mounts;
}

/** "video:*" matches "video:render"; "*" matches everything; otherwise exact. */
export function matchesJobPattern(pattern: string, typeId: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (p === "*" || p === typeId) return true;
  if (p.endsWith(":*")) return typeId.startsWith(p.slice(0, -1));
  return false;
}

export type JobPrincipal = { role: string; toolProfile: string | null; capabilities: string[] };

/** Patterns granted by `jobs:<pattern>` capabilities (e.g. "jobs:video:*"). */
export function grantedJobPatterns(capabilities: string[]): string[] {
  return capabilities.filter((c) => c.startsWith("jobs:")).map((c) => c.slice(5)).filter(Boolean);
}

export function hasAnyJobGrant(user: JobPrincipal): boolean {
  return user.role === "admin" || grantedJobPatterns(user.capabilities).length > 0;
}

/**
 * Who may enqueue a type. Admins may run anything. Members need both the
 * type's allowedProfiles to include their tool profile ("*" = any) and a
 * matching `jobs:<pattern>` capability. Unjailed types are admin-only.
 */
export function canRunJobType(user: JobPrincipal, type: Pick<NormalizedJobType, "id" | "allowedProfiles" | "jail" | "executor">): { ok: true } | { ok: false; reason: string } {
  if (user.role === "admin") return { ok: true };
  if (type.executor !== "in-process" && !type.jail) return { ok: false, reason: `${type.id} runs outside the jail and is admin-only` };
  const profile = user.toolProfile || "chat";
  if (!type.allowedProfiles.includes("*") && !type.allowedProfiles.includes(profile)) {
    return { ok: false, reason: `profile "${profile}" may not run ${type.id}` };
  }
  if (!grantedJobPatterns(user.capabilities).some((p) => matchesJobPattern(p, type.id))) {
    return { ok: false, reason: `no jobs capability grants ${type.id}` };
  }
  return { ok: true };
}
