import test from "node:test";
import assert from "node:assert/strict";

import { getLanguageModel } from "../src/providers/language-model.js";

const ENV_KEYS = [
  "GOOGLE_AI_API_KEY",
  "GEMINI_API_KEY",
  "GEMINI_PRO_API_KEY",
  "OPENAI_COMPATIBLE_BASE_URL",
  "OPENAI_COMPATIBLE_API_KEY",
];

function withEnv(values, fn) {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
  try {
    return fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test("google models use the direct Google provider when a key is set", () => {
  withEnv({ GOOGLE_AI_API_KEY: "test-key" }, () => {
    const model = getLanguageModel("google/gemini-3.7-flash");
    assert.match(model.provider, /^google/);
    assert.equal(model.modelId, "gemini-3.7-flash");
  });
});

test("google models fall back to the OpenAI-compatible provider without a Google key", () => {
  withEnv(
    { OPENAI_COMPATIBLE_BASE_URL: "https://example.com/api/v1", OPENAI_COMPATIBLE_API_KEY: "test-key" },
    () => {
      for (const id of ["google/gemini-3.7-flash", "gemini-3.7-flash"]) {
        const model = getLanguageModel(id);
        assert.match(model.provider, /^openaiCompatible/);
        assert.equal(model.modelId, "google/gemini-3.7-flash");
      }
    },
  );
});

test("google models throw when neither a Google key nor a fallback is configured", () => {
  withEnv({}, () => {
    assert.throws(() => getLanguageModel("google/gemini-3.7-flash"), /GOOGLE_AI_API_KEY/);
  });
});
