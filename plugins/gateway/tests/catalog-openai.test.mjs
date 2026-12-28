import test from "node:test";
import assert from "node:assert/strict";
import { getModelDefinition, registerConfigModels } from "../src/providers/catalog.js";

test("direct-OpenAI catalog entries resolve", () => {
  const top = getModelDefinition("gpt-4.1");
  assert.equal(top?.provider, "openai");
  assert.equal(top?.tier, "top");
  assert.equal(top?.supportsTools, true);

  const base = getModelDefinition("gpt-4.1-mini");
  assert.equal(base?.provider, "openai");
  assert.equal(base?.tier, "base");
  assert.equal(base?.supportsImages, true);

  const gpt5 = getModelDefinition("openai/gpt-5.4");
  assert.equal(gpt5?.contextWindow, 1050000);

  const luna = getModelDefinition("openai/gpt-6-luna");
  assert.equal(luna.provider, "openai");
  assert.equal(luna.apiModelId, "gpt-6-luna");
  assert.equal(luna.api, "responses");
  assert.equal(luna.tier, "mid");
  assert.equal(luna.noTemperature, true);
  assert.equal(luna.supportsTools, true);
  assert.equal(luna.contextWindow, 1050000);
});

test("grok catalog entries use the Grok Build plan, not OpenRouter", () => {
  const grok45 = getModelDefinition("x-ai/grok-4.5");
  assert.equal(grok45.provider, "grok-build");
  assert.equal(grok45.apiModelId, "grok-4.5");
  assert.equal(grok45.noTemperature, true);

  const grok46 = getModelDefinition("x-ai/grok-4.6");
  assert.equal(grok46.provider, "grok-build");
  assert.equal(grok46.apiModelId, "grok-4.6");

  const grok47 = getModelDefinition("x-ai/grok-4.7");
  assert.equal(grok47.provider, "grok-build");
  assert.equal(grok47.apiModelId, "grok-4.7");
});

test("context windows match vendor specs (OpenRouter 2026-08-06)", () => {
  assert.equal(getModelDefinition("x-ai/grok-4.5").contextWindow, 500000);
  assert.equal(getModelDefinition("z-ai/glm-5.1").contextWindow, 204800);
  assert.equal(getModelDefinition("z-ai/glm-5.3").contextWindow, 1048576);
  assert.equal(getModelDefinition("meta/muse-spark-1.2-contributor").contextWindow, 1048576);
  assert.equal(getModelDefinition("google/gemini-3.5-flash").contextWindow, 1048576);
  assert.equal(getModelDefinition("google/gemini-2.5-flash").contextWindow, 1048576);
  assert.equal(getModelDefinition("google/gemini-2.5-pro").contextWindow, 1048576);
  assert.equal(getModelDefinition("openai/gpt-5.4-mini").contextWindow, 400000);
  assert.equal(getModelDefinition("moonshotai/kimi-k2.7-code").contextWindow, 262144);
});

test("registerConfigModels adds a model not in the built-in catalog", () => {
  assert.throws(() => getModelDefinition("acme/config-only"), /Unknown model/);
  registerConfigModels([
    { id: "acme/config-only", provider: "openai-compatible", supportsTools: true, tier: "top" },
  ]);
  const added = getModelDefinition("acme/config-only");
  assert.equal(added.provider, "openai-compatible");
  assert.equal(added.tier, "top");
  registerConfigModels(); // reset to defaults
  assert.throws(() => getModelDefinition("acme/config-only"), /Unknown model/);
});

test("registerConfigModels partial entry overrides only the named keys", () => {
  const before = getModelDefinition("z-ai/glm-5.2");
  assert.equal(before.provider, "openai-compatible");
  registerConfigModels([
    { id: "z-ai/glm-5.2", openRouterRouting: { order: ["custom/fp4"], allow_fallbacks: false } },
  ]);
  const after = getModelDefinition("z-ai/glm-5.2");
  assert.deepEqual(after.openRouterRouting.order, ["custom/fp4"]);
  assert.equal(after.openRouterRouting.allow_fallbacks, false);
  // Untouched built-in fields survive the merge.
  assert.equal(after.provider, "openai-compatible");
  assert.equal(after.tier, before.tier);
  registerConfigModels();
});

test("registerConfigModels is a no-op on absent config", () => {
  registerConfigModels(undefined);
  assert.equal(getModelDefinition("gpt-4.1").provider, "openai");
});

test("registerConfigModels rejects an entry without an id", () => {
  assert.throws(() => registerConfigModels([{ provider: "openai-compatible" }]), /missing id/);
  registerConfigModels(); // reset after the partial mutation attempt
});
