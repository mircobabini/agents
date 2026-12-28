import { test } from "node:test";
import assert from "node:assert/strict";
import { providerOptionsForModel } from "../src/runtime/turn-handler.js";

const compat = (id, extra = {}) => ({ id, provider: "openai-compatible", supportsTools: true, ...extra });

test("reasoning_effort is forwarded for Gemini via the openai-compatible provider", () => {
  const opts = providerOptionsForModel(compat("google/gemini-3.7-flash"), { reasoning_effort: "high" });
  assert.equal(opts?.openaiCompatible?.reasoningEffort, "high");
});

test("reasoning_effort still reaches the previously allowed families", () => {
  for (const id of ["openai/gpt-5.6-terra", "x-ai/grok-4.5", "z-ai/glm-5.2", "deepseek/deepseek-v4-pro", "xiaomi/mimo-v2.6-pro", "meta/muse-spark-1.3", "meta/muse-wonder"]) {
    const opts = providerOptionsForModel(compat(id), { reasoning_effort: "medium" });
    assert.equal(opts?.openaiCompatible?.reasoningEffort, "medium", id);
  }
});

test("GPT-6 Luna reasoning effort is forwarded on the direct OpenAI provider, including none", () => {
  const luna = { id: "openai/gpt-6-luna", apiModelId: "gpt-6-luna", provider: "openai", supportsTools: true };
  assert.equal(providerOptionsForModel(luna, { reasoning_effort: "low" })?.openai?.reasoningEffort, "low");
  assert.equal(providerOptionsForModel(luna, { reasoning_effort: "low" })?.openai?.forceReasoning, true);
  assert.equal(providerOptionsForModel(luna, { reasoning_effort: "none" })?.openai?.reasoningEffort, "none");
  assert.equal(providerOptionsForModel(luna, { reasoning_effort: "turbo" }), undefined);
});

test("reasoning_effort is dropped for models outside the allowlist and for invalid levels", () => {
  assert.equal(providerOptionsForModel(compat("moonshotai/kimi-k2.7-code"), { reasoning_effort: "high" })?.openaiCompatible?.reasoningEffort, undefined);
  assert.equal(providerOptionsForModel(compat("google/gemini-3.7-flash"), { reasoning_effort: "turbo" })?.openaiCompatible?.reasoningEffort, undefined);
});
