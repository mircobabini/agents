import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_COMPACTION_CONFIG,
  mergeCompactionConfig,
  resolveCompactionModelId,
} from "../lib/compaction-config.ts";
import { cacheTtlMs, isCacheProbablyWarm } from "../lib/context-compaction.ts";

test("defaults: enabled, cold-cache compaction opt-in, auto checkpoint model", () => {
  assert.equal(DEFAULT_COMPACTION_CONFIG.enabled, true);
  assert.equal(DEFAULT_COMPACTION_CONFIG.compactOnColdCache, false);
  assert.equal(DEFAULT_COMPACTION_CONFIG.model, "auto");
});

test("merge keeps defaults for missing/invalid fields", () => {
  const merged = mergeCompactionConfig({
    compactOnColdCache: true,
    model: "  ",
    reserveTokens: -5,
    highWaterRatio: 0.8,
  });
  assert.equal(merged.enabled, true);
  assert.equal(merged.compactOnColdCache, true);
  assert.equal(merged.model, "auto");
  assert.equal(merged.reserveTokens, undefined);
  assert.equal(merged.highWaterRatio, 0.8);
  assert.equal(merged.cacheTtlMs.anthropic, 5 * 60_000);
});

test("merge overlays per-provider cache TTLs without dropping the rest", () => {
  const merged = mergeCompactionConfig({ cacheTtlMs: { anthropic: 60 * 60_000 } });
  assert.equal(merged.cacheTtlMs.anthropic, 60 * 60_000);
  assert.equal(merged.cacheTtlMs.openai, 10 * 60_000);
  assert.equal(merged.cacheTtlMs.default, 5 * 60_000);
});

test("cacheTtlMs honors overrides ahead of built-ins", () => {
  assert.equal(cacheTtlMs("anthropic", { anthropic: 3_600_000 }), 3_600_000);
  assert.equal(cacheTtlMs("anthropic", {}), 5 * 60_000);
  assert.equal(cacheTtlMs("some-new-provider", { default: 120_000 }), 120_000);
  assert.equal(cacheTtlMs("some-new-provider"), 5 * 60_000);
});

test("isCacheProbablyWarm respects TTL overrides", () => {
  const twentyMinAgo = new Date(Date.now() - 20 * 60_000).toISOString();
  assert.ok(!isCacheProbablyWarm(twentyMinAgo, "anthropic"));
  assert.ok(isCacheProbablyWarm(twentyMinAgo, "anthropic", Date.now(), { anthropic: 30 * 60_000 }));
});

test("resolveCompactionModelId: per-model wins, then global, 'same' = chat model", () => {
  assert.equal(resolveCompactionModelId("kimi-k2.5", "same", "claude-opus-5", "cheap-base"), "kimi-k2.5");
  assert.equal(resolveCompactionModelId("same", "auto", "claude-opus-5", "cheap-base"), "claude-opus-5");
  assert.equal(resolveCompactionModelId(null, "same", "claude-opus-5", "cheap-base"), "claude-opus-5");
  assert.equal(resolveCompactionModelId(undefined, "auto", "claude-opus-5", "cheap-base"), "cheap-base");
  assert.equal(resolveCompactionModelId(undefined, "auto", "claude-opus-5", null), "claude-opus-5");
  assert.equal(resolveCompactionModelId("", "glm-5.2", "claude-opus-5", "cheap-base"), "glm-5.2");
});
