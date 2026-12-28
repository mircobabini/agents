import { test } from "node:test";
import assert from "node:assert/strict";
import { generateText } from "ai";
import { getLanguageModel } from "../src/providers/language-model.js";
import { registerConfigModels } from "../src/providers/catalog.js";
import { providerOptionsForModel } from "../src/runtime/turn-handler.js";

test("openRouterRouting reaches the request body as `provider`", async () => {
  const routing = { order: ["inference-net/fp8"], allow_fallbacks: false };
  const def = { id: "deepseek/test-routing-model", provider: "openai-compatible", supportsTools: true, openRouterRouting: routing };
  registerConfigModels([def]);
  process.env.OPENAI_COMPATIBLE_BASE_URL ||= "https://example.invalid/api/v1";
  process.env.OPENAI_COMPATIBLE_API_KEY ||= "test-key";
  const realFetch = globalThis.fetch;
  let body;
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({
      id: "x", object: "chat.completion", created: 0, model: def.id, provider: "InferenceNet",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cost: 0.0001 },
    }), { headers: { "content-type": "application/json" } });
  };
  try {
    await generateText({ model: getLanguageModel(def.id), prompt: "hi", providerOptions: providerOptionsForModel(def, { reasoning_effort: "high" }) });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(body.provider, routing);
  assert.equal(body.reasoning_effort, "high");
});
