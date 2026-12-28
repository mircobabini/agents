/**
 * Pure parser for inline ```decision and ```decision-resolve fenced blocks.
 * Shared by server-side ingestion (watcher / message persistence) and client
 * MarkdownContent rendering so fenced asks collapse into compact status chips.
 */

export type DecisionOption = {
  label: string;
  description?: string;
  value?: string;
};

export type ParsedDecisionBlock = {
  sourceKey: string;
  hasExplicitKey: boolean;
  title: string;
  problem: string;
  options: DecisionOption[];
  recommendedIndex: number | null;
  recommendationReason: string | null;
  priority: "high" | "normal" | "low";
  reversibility: "reversible" | "irreversible" | "unknown";
  category: string | null;
  confidence: number | null;
  workerThreadId: string | null;
  evidence: string[];
  /** "action": a task the user does themselves (steps + Done); "choice": a 1-3-1 pick. */
  kind: "choice" | "action";
  steps: string[];
};

export type ParsedResolveBlock = {
  id: string | null;
  sourceKey: string | null;
  seq: number | null;
  chosenIndex: number | null;
  chosenLabel: string | null;
  note: string | null;
  status: "resolved_in_chat" | "resolved" | "dismissed";
};

function cleanStr(v: unknown, max = 2000): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

function stableHash(input: string): string {
  // Deterministic 32-bit FNV-1a hash so blocks without an explicit key dedupe reliably.
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `auto_${(h >>> 0).toString(36)}`;
}

function normalizeOptions(raw: unknown): DecisionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: DecisionOption[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const label = item.trim();
      if (label) out.push({ label: label.slice(0, 240) });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const label = cleanStr(obj.label ?? obj.title ?? obj.option ?? obj.text, 240);
      if (!label) continue;
      const description = cleanStr(obj.description ?? obj.desc ?? obj.detail ?? obj.tradeoff, 500) ?? undefined;
      const value = cleanStr(obj.value ?? obj.id, 120) ?? undefined;
      out.push({ label, ...(description ? { description } : {}), ...(value ? { value } : {}) });
    }
  }
  return out.slice(0, 8);
}

function normalizePriority(v: unknown): "high" | "normal" | "low" {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "high" || s === "urgent" || s === "critical") return "high";
  if (s === "low") return "low";
  return "normal";
}

function normalizeReversibility(v: unknown): "reversible" | "irreversible" | "unknown" {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "irreversible" || s === "hard" || s === "one-way") return "irreversible";
  if (s === "reversible" || s === "two-way" || s === "easy") return "reversible";
  return s ? "unknown" : "reversible";
}

/** Steps for an action card: short single lines, capped. */
export function normalizeSteps(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((s) => (typeof s === "string" ? s.replace(/[\r\n]+/g, " ").trim().slice(0, 300) : ""))
    .filter(Boolean)
    .slice(0, 12);
}

function normalizeConfidence(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const pct = v > 0 && v <= 1 ? Math.round(v * 100) : Math.round(v);
  return Math.max(0, Math.min(100, pct));
}

function normalizeEvidence(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((e) => (typeof e === "string" ? e.trim().slice(0, 300) : ""))
    .filter(Boolean)
    .slice(0, 10);
}

/** Parse a single ```decision block body (JSON). Returns null if invalid. */
export function parseDecisionBlock(raw: string): ParsedDecisionBlock | null {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw.trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const title = cleanStr(obj.title ?? obj.question ?? obj.ask, 240);
  const problem = cleanStr(obj.problem ?? obj.context ?? obj.summary ?? title, 1600);
  const rawKind = typeof (obj.kind ?? obj.type) === "string" ? String(obj.kind ?? obj.type).trim().toLowerCase() : "";
  const steps = normalizeSteps(obj.steps);
  const givenOptions = normalizeOptions(obj.options ?? obj.choices);
  // A block with real options stays a choice, whatever its kind/type says.
  const kind: "choice" | "action" = (rawKind === "action" || rawKind === "task") && givenOptions.length === 0 ? "action" : "choice";
  // An action card's one answer is Done; the store fills it in.
  const options = kind === "action" ? [{ label: "Done" }] : givenOptions;
  if (!title || !problem || options.length === 0) return null;

  let recommendedIndex: number | null = null;
  const rawRec = obj.recommendedIndex ?? obj.recommended_index ?? obj.recommended ?? obj.recommendation_index;
  if (typeof rawRec === "number" && Number.isInteger(rawRec) && rawRec >= 0 && rawRec < options.length) {
    recommendedIndex = rawRec;
  } else if (typeof rawRec === "string") {
    const idx = options.findIndex((o) => o.value === rawRec || o.label.toLowerCase() === rawRec.trim().toLowerCase());
    if (idx >= 0) recommendedIndex = idx;
  } else if (Array.isArray(obj.options)) {
    const flagged = obj.options.findIndex((o) => !!o && typeof o === "object" && (o as { recommended?: unknown }).recommended === true);
    if (flagged >= 0) recommendedIndex = flagged;
  }

  const explicitKey = cleanStr(obj.key ?? obj.id ?? obj.sourceKey ?? obj.source_key, 120);
  const sourceKey = explicitKey ?? stableHash(`${title}|${options.map((o) => o.label).join("|")}`);

  return {
    sourceKey,
    hasExplicitKey: explicitKey !== null,
    title,
    problem,
    options,
    recommendedIndex,
    recommendationReason: cleanStr(obj.recommendationReason ?? obj.recommendation_reason ?? obj.reason ?? obj.why, 1000),
    priority: normalizePriority(obj.priority ?? obj.urgency),
    reversibility: normalizeReversibility(obj.reversibility),
    category: cleanStr(obj.category ?? (kind === "choice" && rawKind !== "choice" ? obj.kind : null), 60),
    confidence: normalizeConfidence(obj.confidence),
    workerThreadId: cleanStr(obj.workerThreadId ?? obj.worker_thread_id ?? obj.workerId ?? obj.worker, 64),
    evidence: normalizeEvidence(obj.evidence ?? obj.links),
    kind,
    steps: kind === "action" ? steps : [],
  };
}

/** Parse a single ```decision-resolve block body (JSON). Returns null if invalid. */
export function parseResolveBlock(raw: string): ParsedResolveBlock | null {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw.trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const id = cleanStr(obj.id ?? obj.decisionId ?? obj.decision_id, 120);
  const sourceKey = cleanStr(obj.key ?? obj.sourceKey ?? obj.source_key, 120);
  const seq = typeof obj.seq === "number" && Number.isInteger(obj.seq) && obj.seq > 0 ? obj.seq : null;
  if (!id && !sourceKey && seq === null) return null;

  const chosenIndex = typeof obj.chosenIndex === "number" && Number.isInteger(obj.chosenIndex)
    ? obj.chosenIndex
    : typeof obj.chosen_index === "number" && Number.isInteger(obj.chosen_index)
      ? obj.chosen_index
      : null;
  const chosenLabel = cleanStr(obj.chosenLabel ?? obj.chosen_label ?? obj.choice ?? obj.outcome, 240);
  const note = cleanStr(obj.note ?? obj.reason ?? obj.resolution_note, 1000);
  const rawStatus = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
  const status: ParsedResolveBlock["status"] = rawStatus === "dismissed"
    ? "dismissed"
    : rawStatus === "resolved"
      ? "resolved"
      : "resolved_in_chat";

  return { id, sourceKey, seq, chosenIndex, chosenLabel, note, status };
}

const FENCE_RE = /```(decision-resolve|decision)\s*\r?\n([\s\S]*?)```/g;

/** Extract all valid decision and decision-resolve fenced blocks from markdown text. */
export function extractDecisionBlocks(markdown: string): {
  decisions: ParsedDecisionBlock[];
  resolutions: ParsedResolveBlock[];
} {
  const decisions: ParsedDecisionBlock[] = [];
  const resolutions: ParsedResolveBlock[] = [];
  if (!markdown || !markdown.includes("```decision")) return { decisions, resolutions };
  for (const m of markdown.matchAll(FENCE_RE)) {
    const lang = m[1];
    const body = m[2];
    if (lang === "decision") {
      const parsed = parseDecisionBlock(body);
      if (parsed) decisions.push(parsed);
    } else if (lang === "decision-resolve") {
      const parsed = parseResolveBlock(body);
      if (parsed) resolutions.push(parsed);
    }
  }
  return { decisions, resolutions };
}
