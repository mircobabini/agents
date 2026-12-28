/**
 * Global context-compaction settings.
 *
 * Loaded from config/compaction.json if it exists (copy
 * config/compaction.example.json to customize). Applies to all models;
 * per-model fields in config/models.json (contextWindow, inputBudgetTokens,
 * compactionModel) still win over these globals where they overlap.
 */

export type CompactionConfig = {
  /** Master switch. false = pre-compaction behavior (provider errors on overflow). */
  enabled: boolean;
  /** Also compact when the provider prompt cache has likely expired. */
  compactOnColdCache: boolean;
  /**
   * Estimated prompt-cache TTL per provider in ms (key "default" is the
   * fallback). Only consulted when compactOnColdCache is true.
   */
  cacheTtlMs: Record<string, number>;
  /**
   * Which model writes checkpoints: "auto" = cheap auto-router base tier,
   * "same" = the model doing the talking, or any explicit model id.
   * A per-model compactionModel in config/models.json takes precedence.
   */
  model: "auto" | "same" | string;
  /** Trigger headroom kept below the context window. */
  reserveTokens?: number;
  /** Recent conversation kept verbatim when compacting. */
  keepRecentTokens?: number;
  /** Proactive trigger point as a fraction of (window - reserve). 0.5-0.9. */
  highWaterRatio?: number;
};

export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  enabled: true,
  compactOnColdCache: false,
  cacheTtlMs: {
    anthropic: 5 * 60_000,
    openai: 10 * 60_000,
    "openai-compatible": 30 * 60_000,
    openrouter: 30 * 60_000,
    default: 5 * 60_000,
  },
  model: "auto",
};

let cached: CompactionConfig | null = null;

export function getCompactionConfig(): CompactionConfig {
  if (cached !== null) return cached;

  if (typeof window !== "undefined") {
    cached = DEFAULT_COMPACTION_CONFIG;
    return cached;
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("node:fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require("node:path");
    const configPath = path.join(process.cwd(), "config", "compaction.json");
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<CompactionConfig>;
    cached = mergeCompactionConfig(parsed);
  } catch {
    cached = DEFAULT_COMPACTION_CONFIG;
  }
  return cached;
}

/** Exported for tests; merges a partial user config over the defaults. */
export function mergeCompactionConfig(parsed: Partial<CompactionConfig>): CompactionConfig {
  const base = DEFAULT_COMPACTION_CONFIG;
  return {
    enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : base.enabled,
    compactOnColdCache: typeof parsed.compactOnColdCache === "boolean"
      ? parsed.compactOnColdCache
      : base.compactOnColdCache,
    cacheTtlMs: { ...base.cacheTtlMs, ...(parsed.cacheTtlMs || {}) },
    model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : base.model,
    reserveTokens: numberOrUndefined(parsed.reserveTokens),
    keepRecentTokens: numberOrUndefined(parsed.keepRecentTokens),
    highWaterRatio: numberOrUndefined(parsed.highWaterRatio),
  };
}

/**
 * Resolve which model writes the checkpoint. A per-model compactionModel
 * (config/models.json) wins over the global setting; "same" means the chat
 * model itself; "auto" (or empty) means the cheap auto-router base tier.
 */
export function resolveCompactionModelId(
  perModelSetting: string | null | undefined,
  globalSetting: string,
  chatModelId: string,
  autoBaseModelId: string | null | undefined,
): string {
  const pick = perModelSetting?.trim() || globalSetting;
  if (pick === "same") return chatModelId;
  if (!pick || pick === "auto") return autoBaseModelId || chatModelId;
  return pick;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
