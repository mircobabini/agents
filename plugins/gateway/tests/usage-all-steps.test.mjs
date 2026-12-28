import { test } from "node:test";
import assert from "node:assert/strict";
import { extractUsageMetadata, recoverToolMarkupLeak, runWithTurnTimeout } from "../src/runtime/turn-handler.js";

test("usage sums every tool-loop step, not just the last", () => {
  const step = (input, cached, output, extra = {}) => ({
    usage: { inputTokens: input, outputTokens: output, inputTokenDetails: { cacheReadTokens: cached }, outputTokenDetails: { reasoningTokens: 1 }, raw: { cost: 0.001 } },
    response: { body: { provider: "InferenceNet" } },
    ...extra,
  });
  const result = { usage: { inputTokens: 300, outputTokens: 30 }, steps: [step(100, 0, 10), step(200, 90, 20), step(300, 180, 30)] };
  const usage = extractUsageMetadata(result);
  assert.equal(usage.inputTokens, 600);
  assert.equal(usage.outputTokens, 60);
  assert.equal(usage.cachedInputTokens, 270);
  assert.equal(usage.inputTokenDetails.noCacheTokens, 330);
  assert.equal(usage.reasoningTokens, 3);
  assert.equal(usage.steps, 3);
  assert.ok(Math.abs(usage.costUsd - 0.003) < 1e-12);
  assert.deepEqual(usage.servedProviders, ["InferenceNet"]);
});

test("usage omits costUsd when a step has no billed cost", () => {
  const usage = extractUsageMetadata({ steps: [{ usage: { inputTokens: 5, outputTokens: 1 } }] });
  assert.equal(usage.costUsd, undefined);
  assert.equal(usage.inputTokens, 5);
});

test("a timed-out turn's finalization call is counted on top of the finished steps", async () => {
  const completedSteps = [
    { usage: { inputTokens: 100, outputTokens: 10 }, toolResults: [{ toolName: "search" }] },
    { usage: { inputTokens: 200, outputTokens: 20 }, toolResults: [{ toolName: "search" }] },
  ];
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  const result = await runWithTurnTimeout(async () => { throw timeout; }, {
    completedSteps,
    finalize: async () => ({ text: "Here is what I found.", usage: { inputTokens: 400, outputTokens: 40 } }),
  });
  assert.equal(result.finalized, true);
  const usage = extractUsageMetadata(result);
  assert.equal(usage.inputTokens, 700);
  assert.equal(usage.outputTokens, 70);
  assert.equal(usage.steps, 3);
});

test("a tool-markup finalize call is counted on top of the loop's steps", async () => {
  const result = {
    text: "<function_calls><invoke name=\"search\"></invoke></function_calls>",
    finishReason: "stop",
    steps: [{ usage: { inputTokens: 100, outputTokens: 10 } }],
  };
  const recovered = await recoverToolMarkupLeak(result, {
    finalize: async () => ({ text: "Clean answer.", usage: { inputTokens: 50, outputTokens: 5 } }),
  });
  assert.equal(recovered.toolMarkup.action, "finalize");
  const usage = extractUsageMetadata(recovered);
  assert.equal(usage.inputTokens, 150);
  assert.equal(usage.outputTokens, 15);
});
