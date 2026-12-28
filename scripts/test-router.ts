/**
 * Auto-Router Evaluation Script
 *
 * Tests the Stranger Agents auto-model classifier against a set of known-tier prompts
 * and reports accuracy + latency.
 *
 * Usage:
 *   npx tsx scripts/test-router.ts [--regex]
 *
 * Flags:
 *   --regex   Force regex fallback (skip LLM classifier)
 *
 * Required env vars (for LLM mode):
 *   OPENAI_COMPATIBLE_BASE_URL  — e.g. https://openrouter.ai/api/v1
 *   OPENAI_COMPATIBLE_API_KEY   — your OpenRouter API key
 *
 * ---
 * Cost comparison — Gemini 3.1 Flash-Lite (classifier) vs alternatives:
 *
 *   Model                        Input $/1M    Output $/1M
 *   Gemini 3.1 Flash-Lite        ~$0.01        ~$0.02       (effectively free)
 *   Gemini 2.5 Flash             ~$0.15        ~$0.60
 *   Claude Haiku 4.5             ~$0.80        ~$4.00
 *   Claude Sonnet 4.6            ~$3.00        ~$15.00
 *
 * Each classification call uses ~200 input tokens + ~30 output tokens.
 * At Flash-Lite rates that's ~$0.000003 per call — roughly 300k classifications
 * per dollar. Using Haiku would cost ~260x more; Sonnet ~750x more.
 * ---
 */

import { pickAutoModel, pickAutoModelByRegex, type AutoDecision } from "../lib/auto-model";
import type { AutoTier } from "../lib/models";

// ── Test cases ──────────────────────────────────────────────────────

type TestCase = {
  prompt: string;
  expectedTier: AutoTier;
  category: string;
};

const testCases: TestCase[] = [
  // Base tier — simple chat, greetings, acknowledgements
  { prompt: "hello", expectedTier: "base", category: "greeting" },
  { prompt: "thanks", expectedTier: "base", category: "acknowledgement" },
  { prompt: "what time is it", expectedTier: "base", category: "simple-qa" },
  { prompt: "ok", expectedTier: "base", category: "acknowledgement" },
  { prompt: "yes", expectedTier: "base", category: "acknowledgement" },
  { prompt: "how are you?", expectedTier: "base", category: "greeting" },
  { prompt: "what's 2 + 2?", expectedTier: "base", category: "simple-qa" },
  { prompt: "who are you?", expectedTier: "base", category: "simple-qa" },
  { prompt: "good morning", expectedTier: "base", category: "greeting" },
  { prompt: "lol", expectedTier: "base", category: "acknowledgement" },

  // Mid tier — writing, drafting, content production
  { prompt: "write a blog post about productivity tips for remote workers", expectedTier: "mid", category: "writing" },
  { prompt: "draft an email to the team about the new policy", expectedTier: "mid", category: "writing" },
  { prompt: "create a markdown document outlining our API endpoints", expectedTier: "mid", category: "writing" },
  { prompt: "edit the intro paragraph to be more engaging", expectedTier: "mid", category: "editing" },
  { prompt: "summarize this article for me", expectedTier: "mid", category: "writing" },
  { prompt: "rewrite the conclusion to sound more confident", expectedTier: "mid", category: "editing" },
  { prompt: "generate a product description for our new feature", expectedTier: "mid", category: "writing" },
  { prompt: "compose a newsletter update about Q1 results", expectedTier: "mid", category: "writing" },
  { prompt: "outline the chapters for a guide on membership sites", expectedTier: "mid", category: "writing" },
  { prompt: "build a landing page copy for the spring sale", expectedTier: "mid", category: "writing" },

  // Top tier — strategy, planning, debugging, architecture
  { prompt: "review this architecture and identify potential bottlenecks", expectedTier: "top", category: "architecture" },
  { prompt: "debug why the auth system is rejecting valid tokens", expectedTier: "top", category: "debugging" },
  { prompt: "plan the migration strategy from monolith to microservices", expectedTier: "top", category: "planning" },
  { prompt: "analyze the security implications of switching to OAuth2", expectedTier: "top", category: "analysis" },
  { prompt: "evaluate whether we should use PostgreSQL or DynamoDB for this workload", expectedTier: "top", category: "analysis" },
  { prompt: "what's the best approach to handle rate limiting at scale", expectedTier: "top", category: "strategy" },
  { prompt: "think through the trade-offs of server-side vs client-side rendering", expectedTier: "top", category: "analysis" },
  { prompt: "brainstorm a content strategy for Q2", expectedTier: "top", category: "strategy" },
  { prompt: "diagnose why the test suite is flaky on CI", expectedTier: "top", category: "debugging" },
  { prompt: "design a system for real-time collaboration on documents", expectedTier: "top", category: "architecture" },
];

// ── Runner ──────────────────────────────────────────────────────────

const useRegex = process.argv.includes("--regex");

type Result = {
  prompt: string;
  expected: AutoTier;
  actual: AutoTier;
  model: string;
  reason: string;
  method: string;
  correct: boolean;
  latencyMs: number;
};

function tierFromModel(decision: AutoDecision): AutoTier {
  // Reverse-map the model ID back to its tier.
  // The decision doesn't directly include the tier, so we infer it
  // from the reason field or known model mappings.
  const reason = decision.reason.toLowerCase();
  if (reason === "base") return "base";
  if (reason === "strategy" || reason === "planning" || reason === "debugging" ||
      reason === "architecture" || reason === "analysis") return "top";
  if (reason === "writing" || reason === "tool-loop" || reason === "editing") return "mid";

  // For LLM classifier, reason is freeform — check the model ID against tier models
  // We need a different approach: import getAutoTierModel and compare
  const { getAutoTierModel } = require("../lib/models") as typeof import("../lib/models");
  const baseModel = getAutoTierModel("base");
  const midModel = getAutoTierModel("mid");
  const topModel = getAutoTierModel("top");

  if (decision.model === topModel) return "top";
  if (decision.model === midModel) return "mid";
  if (decision.model === baseModel) return "base";

  // Fallback: assume mid
  return "mid";
}

async function runTest(tc: TestCase): Promise<Result> {
  const start = performance.now();
  let decision: AutoDecision;

  if (useRegex) {
    decision = pickAutoModelByRegex(tc.prompt);
  } else {
    decision = await pickAutoModel(tc.prompt);
  }

  const latencyMs = performance.now() - start;
  const actualTier = tierFromModel(decision);

  return {
    prompt: tc.prompt,
    expected: tc.expectedTier,
    actual: actualTier,
    model: decision.model,
    reason: decision.reason,
    method: decision.method,
    correct: actualTier === tc.expectedTier,
    latencyMs,
  };
}

async function main() {
  console.log("=".repeat(72));
  console.log("  Stranger Agents Auto-Router Evaluation");
  console.log(`  Mode: ${useRegex ? "REGEX (fallback)" : "LLM (Gemini Flash-Lite)"}`);
  console.log(`  Test cases: ${testCases.length}`);
  console.log("=".repeat(72));
  console.log();

  const results: Result[] = [];

  for (const tc of testCases) {
    const result = await runTest(tc);
    results.push(result);

    const icon = result.correct ? "PASS" : "FAIL";
    const pad = tc.prompt.length > 55 ? tc.prompt.slice(0, 52) + "..." : tc.prompt.padEnd(55);
    console.log(
      `  [${icon}] ${pad}  expected=${result.expected}  got=${result.actual}  (${result.latencyMs.toFixed(0)}ms) ${result.method}`
    );
  }

  // ── Summary ─────────────────────────────────────────────────────

  console.log();
  console.log("-".repeat(72));

  const correct = results.filter((r) => r.correct).length;
  const total = results.length;
  const accuracy = ((correct / total) * 100).toFixed(1);
  const avgLatency = (results.reduce((sum, r) => sum + r.latencyMs, 0) / total).toFixed(0);

  console.log(`  Accuracy: ${correct}/${total} (${accuracy}%)`);
  console.log(`  Avg latency: ${avgLatency}ms per classification`);
  console.log();

  // Per-tier breakdown
  for (const tier of ["base", "mid", "top"] as AutoTier[]) {
    const tierResults = results.filter((r) => r.expected === tier);
    const tierCorrect = tierResults.filter((r) => r.correct).length;
    const tierTotal = tierResults.length;
    const tierAccuracy = tierTotal > 0 ? ((tierCorrect / tierTotal) * 100).toFixed(0) : "N/A";
    console.log(`  ${tier.padEnd(5)} tier: ${tierCorrect}/${tierTotal} (${tierAccuracy}%)`);
  }

  // Show misclassifications
  const failures = results.filter((r) => !r.correct);
  if (failures.length > 0) {
    console.log();
    console.log("  Misclassifications:");
    for (const f of failures) {
      console.log(`    "${f.prompt}"`);
      console.log(`      expected=${f.expected} got=${f.actual} reason="${f.reason}"`);
    }
  }

  console.log();
  console.log("-".repeat(72));

  // Exit with error code if accuracy is below threshold
  if (correct / total < 0.8) {
    console.log("  WARNING: Accuracy below 80% threshold");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
