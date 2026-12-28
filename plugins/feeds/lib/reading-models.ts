/**
 * Reading-model selection + native-Kimi → OpenRouter fallback.
 *
 * Skim can run on its own model (STRANGER_AGENTS_READING_MODEL_SKIM); on quota
 * it falls back to its explicit fallback, else the standard reading model.
 *
 * Native Kimi coding (api.kimi.com via pi OAuth) is the preferred reader.
 * When that subscription is out of quota, fall back to the same Kimi
 * weights on OpenRouter instead of retrying the dead provider.
 */

import type { ReasoningLevel } from "@/lib/models";
import { parseReasoningLevel } from "@/lib/reasoning-options";

export type ReadingModelEnv = Record<string, string | undefined>;
export type ReadingDepth = "skim" | "read" | "deep";

/** Native Kimi coding IDs → equivalent OpenRouter model IDs. */
export const KIMI_OPENROUTER_EQUIVALENTS: Record<string, string> = {
  "kimi-for-coding": "moonshotai/kimi-k2.7-code",
  k3: "moonshotai/kimi-k3",
};

const exhaustedModels = new Set<string>();

/** Dedicated-skim-model failure state: consecutive failures, cooldown end, and whether the outage was reported. */
const skimFailures = new Map<string, { count: number; until: number; down: boolean }>();

type SkimModelEvent = { kind: "down"; modelId: string; error: string } | { kind: "recovered"; modelId: string };

/** Once-per-outage skim model report; log only for now, the hook for future job-failure notifications. */
function reportSkimModel(event: SkimModelEvent): void {
  console.warn(
    event.kind === "down"
      ? `[reading] skim model ${event.modelId} down (${event.error}); skims use fallbacks until it recovers`
      : `[reading] skim model ${event.modelId} recovered`,
  );
}

/** How long a failing dedicated skim model is skipped. */
export const SKIM_MODEL_COOLDOWN_MS = 15 * 60_000;
/** Consecutive transient failures that start a cooldown; setup errors start one at once. */
export const SKIM_MODEL_FAILURE_LIMIT = 3;

/** Model per reading depth; skim and deep default to the standard reading model. */
export function readingModelsFromEnv(env: ReadingModelEnv = process.env): Record<ReadingDepth, string> {
  const standard = env.STRANGER_AGENTS_READING_MODEL?.trim() || "claude-sonnet-4-6";
  return {
    skim: env.STRANGER_AGENTS_READING_MODEL_SKIM?.trim() || standard,
    read: standard,
    deep: env.STRANGER_AGENTS_READING_MODEL_DEEP?.trim() || standard,
  };
}

/** Reasoning effort per reading depth; unset or unknown = the model's default. */
export function readingEffortsFromEnv(
  env: ReadingModelEnv = process.env,
): Record<ReadingDepth, ReasoningLevel | undefined> {
  return {
    skim: parseReasoningLevel(env.STRANGER_AGENTS_READING_EFFORT_SKIM),
    read: parseReasoningLevel(env.STRANGER_AGENTS_READING_EFFORT),
    deep: parseReasoningLevel(env.STRANGER_AGENTS_READING_EFFORT_DEEP),
  };
}

export function fallbackForReadingModel(
  modelId: string,
  env: ReadingModelEnv = process.env,
): string | null {
  const { skim, read: standard, deep } = readingModelsFromEnv(env);

  if (modelId === deep) {
    const explicit = env.STRANGER_AGENTS_READING_MODEL_DEEP_FALLBACK?.trim();
    if (explicit && explicit !== modelId) return explicit;
  }
  if (modelId === skim && skim !== standard && skim !== deep) {
    const explicit = env.STRANGER_AGENTS_READING_MODEL_SKIM_FALLBACK?.trim();
    if (explicit && explicit !== modelId) return explicit;
    // A dedicated skim model falls back to the standard reading model.
    return standard;
  }
  if (modelId === standard) {
    const explicit = env.STRANGER_AGENTS_READING_MODEL_FALLBACK?.trim();
    if (explicit && explicit !== modelId) return explicit;
  }
  const mapped = KIMI_OPENROUTER_EQUIVALENTS[modelId];
  return mapped && mapped !== modelId ? mapped : null;
}

export function isLlmUsageError(err: unknown): boolean {
  if (err == null) return false;
  const rec = typeof err === "object" ? (err as Record<string, unknown>) : null;
  if (errorStatus(err) === 429) return true;
  const nested = rec?.data;
  if (nested && typeof nested === "object") {
    const code = Number((nested as { error?: { code?: unknown } }).error?.code);
    if (code === 429) return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /usage limit|quota will be refreshed|insufficient.{0,24}(quota|credits?)|exceeded.{0,24}(quota|limit)|billing cycle|out of credits?|credit.?limit|rate.?limit|too many requests|\b429\b/i.test(
    msg,
  );
}

const AUTH_FAILURE_RE =
  /auth command (failed|returned an empty token)|missing authentication|missing baseurl|missing [a-z_]*api_key|[a-z_]*base_url required|cannot find (module|package)|err_module_not_found|unauthorized|forbidden|upgrade required/i;

/** Status code on the error, or on the last attempt of an AI SDK RetryError, or on its cause. */
export function errorStatus(err: unknown): number {
  for (let e: unknown = err, depth = 0; e && typeof e === "object" && depth < 3; depth++) {
    const rec = e as Record<string, unknown>;
    const status = Number(rec.statusCode ?? rec.status);
    if (Number.isFinite(status) && status > 0) return status;
    e = rec.lastError ?? rec.cause;
  }
  return NaN;
}

/** The error message without a JSON-fallback "Raw: …" model-output snippet, so article text can't match. */
export function errorHead(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const i = msg.indexOf(" Raw: ");
  return i < 0 ? msg : msg.slice(0, i);
}

/** Auth, client-gate, or config failures; a JSON-text retry on the same model can't help. */
export function isAuthFailure(err: unknown): boolean {
  if (err == null) return false;
  if ([401, 403, 426].includes(errorStatus(err))) return true;
  return AUTH_FAILURE_RE.test(errorHead(err));
}

/** Failures that park a dedicated skim model at once. 400 is left out: one bad article can cause it. */
export function isProviderSetupError(err: unknown): boolean {
  return isAuthFailure(err) || errorStatus(err) === 404;
}

/** The skim model, when it differs from the standard and deep models. */
function dedicatedSkimModel(env: ReadingModelEnv): string | null {
  const { skim, read, deep } = readingModelsFromEnv(env);
  return skim !== read && skim !== deep ? skim : null;
}

/** Primary followed by each successive fallback, stopping at a repeat. */
export function readingModelChain(primaryId: string, env: ReadingModelEnv = process.env): string[] {
  const chain = [primaryId];
  const seen = new Set(chain);
  for (let next = fallbackForReadingModel(primaryId, env); next && !seen.has(next); ) {
    chain.push(next);
    seen.add(next);
    next = fallbackForReadingModel(next, env);
  }
  return chain;
}

function isModelUnavailable(modelId: string, now: number): boolean {
  if (exhaustedModels.has(modelId)) return true;
  const f = skimFailures.get(modelId);
  return !!f && f.until > now;
}

export function markReadingModelExhausted(modelId: string): void {
  exhaustedModels.add(modelId);
}

export function resetReadingModelExhaustion(): void {
  exhaustedModels.clear();
  skimFailures.clear();
}

/** First model in the primary's chain that isn't exhausted or cooling down; the last one if all are. */
export function resolveReadingModelId(
  modelId: string,
  env: ReadingModelEnv = process.env,
  now: number = Date.now(),
): string {
  const chain = readingModelChain(modelId, env);
  return chain.find((id) => !isModelUnavailable(id, now)) ?? chain[chain.length - 1];
}

export function noteReadingModelSuccess(modelId: string): void {
  const prev = skimFailures.get(modelId);
  skimFailures.delete(modelId);
  if (prev?.down) reportSkimModel({ kind: "recovered", modelId });
}

/**
 * Record a failure of `currentId` and return the next usable model in the primary's chain, or null.
 * Quota errors mark the failed model exhausted for the process. Any other failure of a dedicated
 * skim model falls through to the next model for this call, and starts a cooldown on a setup error
 * or after SKIM_MODEL_FAILURE_LIMIT consecutive failures. After a cooldown ends, one failed probe
 * parks it again. The first cooldown of an outage is reported as down; the next success as recovered.
 */
export function nextReadingModelOnError(
  primaryId: string,
  currentId: string,
  err: unknown,
  env: ReadingModelEnv = process.env,
  now: number = Date.now(),
): string | null {
  if (isLlmUsageError(err)) {
    markReadingModelExhausted(currentId);
  } else if (currentId === dedicatedSkimModel(env)) {
    const prev = skimFailures.get(currentId);
    const down = prev?.down ?? false;
    const count = (prev?.count ?? 0) + 1;
    // A failed probe after a cooldown re-parks at once.
    const coolDown = down || isProviderSetupError(err) || count >= SKIM_MODEL_FAILURE_LIMIT;
    skimFailures.set(currentId, { count, until: coolDown ? now + SKIM_MODEL_COOLDOWN_MS : 0, down: down || coolDown });
    if (coolDown && !down) {
      reportSkimModel({ kind: "down", modelId: currentId, error: errorHead(err).replace(/\s+/g, " ").slice(0, 300) });
    }
  } else {
    return null;
  }
  const chain = readingModelChain(primaryId, env);
  const at = chain.indexOf(currentId);
  if (at < 0) return null;
  return chain.slice(at + 1).find((id) => !isModelUnavailable(id, now)) ?? null;
}
