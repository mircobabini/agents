import test from "node:test";
import assert from "node:assert/strict";
import { registerConfigModels } from "../src/providers/catalog.js";
import { getLanguageModel, resolveAuthCommand, resetAuthCommandCache } from "../src/providers/language-model.js";
import { buildMessagesForModel, providerOptionsForModel } from "../src/runtime/turn-handler.js";

test("anthropic-compatible requires baseURL and authentication", () => {
  registerConfigModels([
    { id: "test/no-base", provider: "anthropic-compatible" },
    { id: "test/no-auth", provider: "anthropic-compatible", baseURL: "https://example.invalid/v1" },
  ]);
  const prevKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    assert.throws(() => getLanguageModel("test/no-base"), /Missing baseURL/);
    assert.throws(() => getLanguageModel("test/no-auth"), /Missing authentication/);
  } finally {
    if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
    registerConfigModels();
  }
});

test("anthropic-compatible resolves authCommand with caching and refresh", async () => {
  resetAuthCommandCache();
  let calls = 0;
  const cmd = "printf 'tok-123\\n'";
  const t1 = await resolveAuthCommand(cmd);
  const t2 = await resolveAuthCommand(cmd);
  assert.equal(t1, "tok-123");
  assert.equal(t2, "tok-123");

  registerConfigModels([
    {
      id: "kimi-coding/k3.2-flash",
      apiModelId: "k3.2-flash",
      provider: "anthropic-compatible",
      baseURL: "https://api.kimi.com/coding/v1",
      headers: { "User-Agent": "KimiCLI/1.5" },
      authCommand: cmd,
      supportsTools: true,
      supportsImages: true,
      noTemperature: true,
      contextWindow: 1048576,
    },
  ]);
  try {
    const model = getLanguageModel("kimi-coding/k3.2-flash");
    assert.equal(model.modelId, "k3.2-flash");
    calls += 1;
    assert.equal(calls, 1);
  } finally {
    registerConfigModels();
    resetAuthCommandCache();
  }
});

test("providerOptionsForModel and prompt caching handle anthropic-compatible", () => {
  const def = {
    id: "kimi-coding/k3.2-flash",
    provider: "anthropic-compatible",
    supportsTools: true,
  };
  assert.deepEqual(
    providerOptionsForModel(def, { reasoning_effort: "medium" }),
    { anthropic: { thinking: { type: "adaptive" }, effort: "medium" } },
  );
  assert.deepEqual(
    providerOptionsForModel(def, { reasoning_effort: "high" }),
    { anthropic: { thinking: { type: "adaptive" }, effort: "high" } },
  );
  assert.equal(providerOptionsForModel(def, { reasoning_effort: "off" }), undefined);

  const bounded = {
    ...def,
    reasoning: { levels: ["low", "high", "max"], default: "high" },
  };
  assert.deepEqual(
    providerOptionsForModel(bounded, { reasoning_effort: "medium" }),
    { anthropic: { thinking: { type: "adaptive" }, effort: "high" } },
  );

  const msgs = buildMessagesForModel({
    systemParts: { stable: "sys", dynamic: "" },
    history: [],
    text: "hi",
    context: {},
    modelDefinition: def,
  });
  assert.equal(msgs[0]?.providerOptions?.anthropic?.cacheControl?.type, "ephemeral");
});
