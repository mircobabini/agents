import assert from "node:assert/strict";
import test from "node:test";
import type { ChatModel } from "../lib/models";
import { buildReasoningProviderOptions } from "../lib/reasoning-options.ts";

type ModelShape = Pick<ChatModel, "id" | "provider" | "reasoning">;

const k3: ModelShape = {
  id: "k3",
  provider: "anthropic-compatible",
  reasoning: { levels: ["low", "high", "max"], default: "high" },
};
const grokFast: ModelShape = {
  id: "grok-4.7-build-fast",
  provider: "openai-compatible",
  reasoning: { levels: ["low", "medium", "high", "xhigh"], default: "medium" },
};

test("no level, off, or no reasoning block leaves the model default", () => {
  assert.equal(buildReasoningProviderOptions(k3, undefined), undefined);
  assert.equal(buildReasoningProviderOptions(k3, "off"), undefined);
  assert.equal(buildReasoningProviderOptions({ ...grokFast, reasoning: undefined }, "low"), undefined);
});

test("anthropic-compatible sends adaptive thinking + effort, clamping unknown levels to the default", () => {
  assert.deepEqual(buildReasoningProviderOptions(k3, "low"), {
    anthropic: { thinking: { type: "adaptive" }, effort: "low" },
  });
  assert.deepEqual(buildReasoningProviderOptions(k3, "medium"), {
    anthropic: { thinking: { type: "adaptive" }, effort: "high" },
  });
});

test("openai-compatible uses the provider-name-agnostic openaiCompatible key", () => {
  assert.deepEqual(buildReasoningProviderOptions(grokFast, "low"), {
    openaiCompatible: { reasoningEffort: "low" },
  });
});

test("openai and openai-compatible clamp unlisted levels to the model default", () => {
  assert.deepEqual(buildReasoningProviderOptions(grokFast, "max"), {
    openaiCompatible: { reasoningEffort: "medium" },
  });
  const gpt: ModelShape = { id: "gpt-x", provider: "openai", reasoning: { levels: ["low", "high"], default: "high" } };
  assert.deepEqual(buildReasoningProviderOptions(gpt, "xhigh"), { openai: { reasoningEffort: "high" } });
  assert.equal(
    buildReasoningProviderOptions({ ...gpt, reasoning: { levels: ["off", "low"], default: "off" } }, "high"),
    undefined,
  );
});
