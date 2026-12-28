/**
 * OpenRouter Decisions: typed classifier models that answer Choice/Noul questions with
 * probabilities instead of generating text. One call scores every question.
 * Mirrors plugins/gateway/src/providers/decisions.js.
 */

export type DecisionQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "noul"; instructions: string; criteria: { true: string; false: string } };

export type DecisionAnswer = {
  type: "choice" | "noul";
  choice?: string;
  probabilities?: Record<string, number>;
  noul?: number;
};

// Model ids served by the Decisions endpoint. Dated snapshots and the ~ alias resolve too.
const DECISIONS_MODEL_PATTERNS = [
  /^~?typesafe\/jev-(?:latest|.+)$/,
  /^~?perplexity\/pplx-decider(?:-flash)?-v[\d.]+(?:-\d+)?$/,
  /^~?openai\/gpt-6-luna-decisions(?:-\d+)?$/,
  /^~?microsoft\/microsoft-decision-\d+(?:-\d+)?$/,
];

export function isDecisionsModel(modelId: string | null | undefined): boolean {
  const id = String(modelId || "");
  return DECISIONS_MODEL_PATTERNS.some((pattern) => pattern.test(id));
}

/** The Decisions endpoint for the configured OpenRouter base URL; null when none is configured. */
export function resolveDecisionsUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.OPENROUTER_DECISIONS_URL) return env.OPENROUTER_DECISIONS_URL;
  try {
    const base = new URL(env.OPENAI_COMPATIBLE_BASE_URL || "");
    return /(^|\.)openrouter\.ai$/.test(base.hostname) ? `${base.origin}/api/alpha/decisions` : null;
  } catch {
    return null;
  }
}

function resolveApiKey(env: NodeJS.ProcessEnv): string | undefined {
  return env.OPENROUTER_API_KEY || env.OPENAI_COMPATIBLE_API_KEY;
}

/** True when a Decisions endpoint and key are configured. */
export function decisionsReachable(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!resolveDecisionsUrl(env) && !!resolveApiKey(env);
}

// After repeated failures, skip a model briefly so a hung endpoint doesn't delay every turn.
const COOLDOWN_AFTER_FAILURES = 3;
const COOLDOWN_MS = 60_000;
const failures = new Map<string, { count: number; until: number }>();

export async function decide({
  modelId,
  state,
  questions,
  timeoutMs = 1500,
  env = process.env,
}: {
  modelId: string;
  state: Record<string, unknown>;
  questions: Record<string, DecisionQuestion>;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<{ answers: Record<string, DecisionAnswer>; model: string }> {
  const url = resolveDecisionsUrl(env);
  const apiKey = resolveApiKey(env);
  if (!url) throw new Error("Decisions endpoint unavailable: set OPENROUTER_DECISIONS_URL or an OpenRouter OPENAI_COMPATIBLE_BASE_URL");
  if (!apiKey) throw new Error("Missing OPENROUTER_API_KEY or OPENAI_COMPATIBLE_API_KEY");
  const cooldown = failures.get(modelId);
  if (cooldown && cooldown.until > Date.now()) throw new Error(`Decisions ${modelId} cooling down after repeated failures`);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelId, state, questions }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`Decisions ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const body = await response.json();
    if (!body?.answers || typeof body.answers !== "object") throw new Error("Decisions response has no answers");
    failures.delete(modelId);
    return { answers: body.answers, model: body.model || modelId };
  } catch (error) {
    const count = (failures.get(modelId)?.count || 0) + 1;
    failures.set(modelId, { count, until: count >= COOLDOWN_AFTER_FAILURES ? Date.now() + COOLDOWN_MS : 0 });
    throw error;
  }
}

/** Clears failure cooldowns (tests). */
export function resetDecisionsCooldowns(): void {
  failures.clear();
}

/** True when a Noul answer leans yes. */
export function noulYes(answer: DecisionAnswer | undefined, threshold = 0.5): boolean {
  return Number(answer?.noul) >= threshold;
}
