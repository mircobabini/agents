import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  grokApiModelId,
  isGrokBuildModel,
  resetGrokBuildAuthCache,
  resolveGrokBuildToken,
} from "../src/providers/grok-build.js";
import { getModelDefinition } from "../src/providers/catalog.js";
import { getLanguageModel } from "../src/providers/language-model.js";

test("isGrokBuildModel matches catalog grok and grok-build provider", () => {
  assert.equal(isGrokBuildModel({ id: "x-ai/grok-4.5", provider: "grok-build" }), true);
  assert.equal(isGrokBuildModel({ id: "grok-4.6", provider: "openai-compatible" }), true);
  assert.equal(isGrokBuildModel({ id: "z-ai/glm-5.2", provider: "openai-compatible" }), false);
});

test("grokApiModelId strips the OpenRouter-style prefix", () => {
  assert.equal(grokApiModelId({ id: "x-ai/grok-4.5" }), "grok-4.5");
  assert.equal(grokApiModelId({ id: "x-ai/grok-4.5", apiModelId: "grok-4.5" }), "grok-4.5");
  assert.equal(grokApiModelId({ id: "grok-build" }), "grok-build");
});

test("catalog grok models route through Grok Build, not OpenRouter", () => {
  const model = getModelDefinition("x-ai/grok-4.5");
  assert.equal(isGrokBuildModel(model), true);
  assert.equal(model.provider, "grok-build");
  const languageModel = getLanguageModel("x-ai/grok-4.5");
  assert.match(String(languageModel.provider), /^grok-build/);
  assert.equal(String(languageModel.modelId), "grok-4.5");
});

test("resolveGrokBuildToken prefers pi grok-build OAuth over XAI_API_KEY", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "grok-build-auth-"));
  const authPath = path.join(dir, "auth.json");
  writeFileSync(authPath, `${JSON.stringify({
    "grok-build": {
      type: "oauth",
      access: "oauth-token",
      refresh: "refresh-token",
      expires: Date.now() + 60 * 60 * 1000,
    },
  }, null, 2)}\n`);

  const previousAuth = process.env.PI_AUTH_PATH;
  const previousKey = process.env.XAI_API_KEY;
  const previousCli = process.env.GROK_CLI_AUTH_PATH;
  process.env.PI_AUTH_PATH = authPath;
  process.env.XAI_API_KEY = "env-should-not-win";
  process.env.GROK_CLI_AUTH_PATH = path.join(dir, "missing-grok-cli.json");
  resetGrokBuildAuthCache();
  try {
    assert.equal(await resolveGrokBuildToken(), "oauth-token");
  } finally {
    if (previousAuth === undefined) delete process.env.PI_AUTH_PATH;
    else process.env.PI_AUTH_PATH = previousAuth;
    if (previousKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previousKey;
    if (previousCli === undefined) delete process.env.GROK_CLI_AUTH_PATH;
    else process.env.GROK_CLI_AUTH_PATH = previousCli;
    resetGrokBuildAuthCache();
  }
});

test("resolveGrokBuildToken throws when no grok-build auth is configured", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "grok-build-empty-"));
  const previousAuth = process.env.PI_AUTH_PATH;
  const previousKey = process.env.XAI_API_KEY;
  const previousCli = process.env.GROK_CLI_AUTH_PATH;
  process.env.PI_AUTH_PATH = path.join(dir, "auth.json");
  process.env.GROK_CLI_AUTH_PATH = path.join(dir, "grok.json");
  delete process.env.XAI_API_KEY;
  resetGrokBuildAuthCache();
  try {
    await assert.rejects(resolveGrokBuildToken(), /Grok Build auth missing/);
  } finally {
    if (previousAuth === undefined) delete process.env.PI_AUTH_PATH;
    else process.env.PI_AUTH_PATH = previousAuth;
    if (previousKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previousKey;
    if (previousCli === undefined) delete process.env.GROK_CLI_AUTH_PATH;
    else process.env.GROK_CLI_AUTH_PATH = previousCli;
    resetGrokBuildAuthCache();
  }
});

test("resolveGrokBuildToken waits for pi's lock and reuses a token another process refreshed", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "grok-build-lock-"));
  const authPath = path.join(dir, "auth.json");
  const write = (access, refresh, expires) => writeFileSync(authPath, `${JSON.stringify({
    xai: { type: "oauth", access, refresh, expires },
  }, null, 2)}\n`);
  write("stale-token", "old-refresh", Date.now() - 1000);
  mkdirSync(`${authPath}.lock`);

  const previousAuth = process.env.PI_AUTH_PATH;
  const previousFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    return new Response('{"error":"invalid_grant"}', { status: 400 });
  };
  process.env.PI_AUTH_PATH = authPath;
  resetGrokBuildAuthCache();
  try {
    const pending = resolveGrokBuildToken();
    await new Promise((resolve) => setTimeout(resolve, 300));
    write("other-process-token", "new-refresh", Date.now() + 5 * 60 * 60 * 1000);
    rmdirSync(`${authPath}.lock`);
    assert.equal(await pending, "other-process-token");
    assert.equal(fetches, 0);
    assert.equal(existsSync(`${authPath}.lock`), false);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousAuth === undefined) delete process.env.PI_AUTH_PATH;
    else process.env.PI_AUTH_PATH = previousAuth;
    resetGrokBuildAuthCache();
  }
});
