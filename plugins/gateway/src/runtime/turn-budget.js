import { mergeConfigs } from "./acl.js";

export const DEFAULT_TURN_TIMEOUT_MS = 120000;
export const MIN_TURN_TIMEOUT_MS = 10000;
export const MAX_TURN_TIMEOUT_MS = 30 * 60 * 1000;

export const DEFAULT_FINALIZE_TIMEOUT_MS = 30000;
export const MIN_FINALIZE_TIMEOUT_MS = 5000;
export const MAX_FINALIZE_TIMEOUT_MS = 120000;

// Rough wall-clock cost of one tool step (model call + tool run) on a slow model.
export const ESTIMATED_MS_PER_TOOL_STEP = 10000;

export function resolveTurnTimeoutMs(acl = {}) {
  const raw = acl?.loop?.turn_timeout_ms;
  if (raw == null || raw === "") return DEFAULT_TURN_TIMEOUT_MS;
  const configured = Number(raw);
  if (!Number.isFinite(configured)) return DEFAULT_TURN_TIMEOUT_MS;
  if (configured > MAX_TURN_TIMEOUT_MS) {
    // Most likely a units typo; clamping keeps the turn bounded.
    console.warn(`[turn-handler] loop.turn_timeout_ms=${configured} exceeds ${MAX_TURN_TIMEOUT_MS}ms; clamping`);
    return MAX_TURN_TIMEOUT_MS;
  }
  return Math.max(MIN_TURN_TIMEOUT_MS, configured);
}

export function resolveFinalizeTimeoutMs(acl = {}) {
  const configured = Number(acl?.loop?.turn_timeout_finalize_ms);
  if (!Number.isFinite(configured) || configured <= 0) return DEFAULT_FINALIZE_TIMEOUT_MS;
  return Math.min(MAX_FINALIZE_TIMEOUT_MS, Math.max(MIN_FINALIZE_TIMEOUT_MS, configured));
}

/**
 * Profiles whose tool-step cap cannot plausibly finish inside the turn
 * timeout. Mirrors resolveAcl's merge (defaults < permission level < profile)
 * for every level/profile name the deployment defines.
 */
export function findTurnBudgetOverruns(deployment, { msPerStep = ESTIMATED_MS_PER_TOOL_STEP } = {}) {
  const acl = deployment?.acl || {};
  const names = new Set([
    ...Object.keys(acl.permission_levels || {}),
    ...Object.keys(acl.profiles || {}),
  ]);
  const overruns = [];
  for (const name of [...names].sort()) {
    const merged = mergeConfigs(
      mergeConfigs(acl.defaults || {}, acl.permission_levels?.[name] || {}),
      acl.profiles?.[name] || {},
    );
    if (merged.tools?.enabled === false) continue;
    const maxToolSteps = Math.max(0, Number(merged.loop?.max_tool_steps ?? 5) || 0);
    const timeoutMs = resolveTurnTimeoutMs(merged);
    const estimatedMs = maxToolSteps * msPerStep;
    if (estimatedMs > timeoutMs) {
      overruns.push({ profile: name, maxToolSteps, timeoutMs, estimatedMs });
    }
  }
  return overruns;
}

/** One startup log line per distinct step-cap/timeout pair that overruns. */
export function warnOnTurnBudgets(deployment, { warn = console.warn, msPerStep = ESTIMATED_MS_PER_TOOL_STEP } = {}) {
  const overruns = findTurnBudgetOverruns(deployment, { msPerStep });
  const groups = new Map();
  for (const overrun of overruns) {
    const key = `${overrun.maxToolSteps}:${overrun.timeoutMs}`;
    if (!groups.has(key)) groups.set(key, { ...overrun, profiles: [] });
    groups.get(key).profiles.push(overrun.profile);
  }
  for (const { maxToolSteps, timeoutMs, estimatedMs, profiles } of groups.values()) {
    warn(`[gateway] turn budget: max_tool_steps=${maxToolSteps} (~${Math.round(estimatedMs / 1000)}s at ~${msPerStep / 1000}s/step) exceeds loop.turn_timeout_ms=${timeoutMs}; long tool turns will time out for: ${profiles.join(", ")}`);
  }
  return overruns;
}
