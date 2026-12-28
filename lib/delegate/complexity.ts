/**
 * Task complexity analyzer for delegated workers.
 *
 * Pure heuristics (regex + length) — no LLM call. Maps a task description to
 * per-worker resource limits so a trivial lookup doesn't get the same budget
 * as a multi-step research job.
 */

export type Complexity = "trivial" | "simple" | "moderate" | "complex" | "extensive";

export type ComplexityLimits = {
  level: Complexity;
  maxRounds: number;
  /** Hard timeout in milliseconds. */
  timeoutMs: number;
  maxTokens: number;
};

const LIMITS: Record<Complexity, Omit<ComplexityLimits, "level">> = {
  trivial: { maxRounds: 5, timeoutMs: 30_000, maxTokens: 2_000 },
  simple: { maxRounds: 8, timeoutMs: 60_000, maxTokens: 4_000 },
  moderate: { maxRounds: 15, timeoutMs: 120_000, maxTokens: 8_000 },
  complex: { maxRounds: 25, timeoutMs: 180_000, maxTokens: 12_000 },
  extensive: { maxRounds: 40, timeoutMs: 300_000, maxTokens: 16_000 },
};

const EXTENSIVE_SIGNALS = [
  /\b(comprehensive|exhaustive|in.?depth|deep dive|thorough(ly)?)\b/i,
  /\b(refactor|migrat|rewrite|overhaul)\b.*\b(entire|whole|all|codebase|system)\b/i,
  /\b(every|all)\b.*\b(file|page|endpoint|module|component)s?\b/i,
];

const COMPLEX_SIGNALS = [
  /\b(multi-?step|multiple steps|several (steps|stages))\b/i,
  /\b(research|investigate|analyze).*\b(and|then)\b.*\b(implement|write|build|draft)\b/i,
  /\b(architect|design).*(system|pattern)\b/i,
  /\bcompare\b.*\band\b/i,
];

const TRIVIAL_SIGNALS = [
  /^(what|who|when|where|which)\b/i,
  /\b(look ?up|define|definition of|capital of|how many)\b/i,
];

/** Classify a task and return its resource limits. */
export function analyzeComplexity(task: string): ComplexityLimits {
  const text = (task || "").trim();
  const len = text.length;

  let level: Complexity;
  if (EXTENSIVE_SIGNALS.some((re) => re.test(text)) || len > 800) {
    level = "extensive";
  } else if (COMPLEX_SIGNALS.some((re) => re.test(text)) || len > 400) {
    level = "complex";
  } else if (TRIVIAL_SIGNALS.some((re) => re.test(text)) && len < 80) {
    level = "trivial";
  } else if (len < 160) {
    level = "simple";
  } else {
    level = "moderate";
  }

  return { level, ...LIMITS[level] };
}
