// Provider wiring in getLanguageModel (lib/providers.ts) and the LLM classifier path of
// pickAutoModel (lib/auto-model.ts), observed at the outgoing HTTP request.
import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ProvidersModule from "../lib/providers";
import type * as AutoModelModule from "../lib/auto-model";

register("../scripts/test-ts-loader.mjs", import.meta.url);

// config/app.ts snapshots provider env at import time.
for (const key of ["OPENAI_API_KEY", "GOOGLE_AI_API_KEY", "OPENROUTER_DECISIONS_URL", "OPENAI_COMPATIBLE_PROVIDER_NAME"]) delete process.env[key];
Object.assign(process.env, {
  ANTHROPIC_API_KEY: "sk-ant-test",
  OPENAI_COMPATIBLE_BASE_URL: "https://openrouter.ai/api/v",
  OPENAI_COMPATIBLE_API_KEY: "or-test",
  AUTOHUB_BASE_URL: "https://hub.example.com/v1",
  AUTOHUB_API_KEY: "hub-test",
});

const { getLanguageModel }: typeof ProvidersModule = await import("../lib/providers" + ".ts");
const { pickAutoModel, pickAutoModelByRegex }: typeof AutoModelModule = await import("../lib/auto-model" + ".ts");
const { generateText } = await import("ai");

const configDir = mkdtempSync(join(tmpdir(), "providers-"));
const countFile = join(configDir, "auth-runs");
const COUNTING_AUTH = `echo run >> '${countFile}'; printf proxy-token`;
mkdirSync(join(configDir, "config"));
writeFileSync(
  join(configDir, "config", "models.json"),
  JSON.stringify([
    { id: "acme-claude", name: "Claude", provider: "anthropic", supportsTools: true, note: "", tier: "top" },
    {
      id: "acme-proxy", name: "Proxy", provider: "anthropic-compatible", supportsTools: true, note: "",
      baseURL: "https://proxy.example.com/v1", authCommand: COUNTING_AUTH, headers: { "x-acme": "1" },
      defaultProviderOptions: { anthropic: { thinking: { type: "enabled", budgetTokens: 2048 } } },
    },
    { id: "acme-proxy-fail", name: "Fail", provider: "anthropic-compatible", supportsTools: true, note: "", baseURL: "https://proxy.example.com/v1", authCommand: "echo denied >&2; exit 3" },
    { id: "acme-proxy-empty", name: "Empty", provider: "anthropic-compatible", supportsTools: true, note: "", baseURL: "https://proxy.example.com/v1", authCommand: "printf '  \\n'" },
    {
      id: "acme-router", name: "Router", provider: "openai-compatible", supportsTools: true, note: "", tier: "base",
      apiModelId: "acme/router-v2", openRouterRouting: { order: ["acme"], allow_fallbacks: false },
    },
    {
      id: "acme-direct", name: "Direct", provider: "openai-compatible", supportsTools: true, note: "",
      baseURL: "https://llm.example.com/v1", authCommand: "printf direct-token", openRouterRouting: { order: ["ignored"] },
    },
    { id: "autohub:acme-hub", name: "Hub", provider: "autohub", supportsTools: true, note: "", tier: "mid" },
    { id: "acme-judge", name: "Judge", provider: "openai-compatible", supportsTools: false, note: "", classifier: true },
  ]),
);
(globalThis as { require?: NodeJS.Require }).require = createRequire(import.meta.url);
const originalCwd = process.cwd();
process.chdir(configDir);

type Captured = { url: string; headers: Headers; body: Record<string, unknown> };
let requests: Captured[] = [];
let reply: { status: number; text: string } = { status: 200, text: "ok" };
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  requests.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body ?? "{}")) });
  if (reply.status !== 200) return new Response(JSON.stringify({ error: { message: "bad request" } }), { status: reply.status, headers: { "content-type": "application/json" } });
  const payload = url.endsWith("/messages")
    ? { id: "msg_1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: reply.text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
    : { id: "c1", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: reply.text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

after(() => {
  globalThis.fetch = originalFetch;
  process.chdir(originalCwd);
  rmSync(configDir, { recursive: true, force: true });
});
beforeEach(() => {
  requests = [];
  reply = { status: 200, text: "ok" };
});

async function send(modelId: string, ctx?: { userName?: string }) {
  const model = await getLanguageModel(modelId, ctx);
  await generateText({ model, system: "be terse", prompt: "hello", maxRetries: 0 });
  assert.equal(requests.length, 1);
  return requests[0];
}

test("the auto pseudo-model must be resolved before reaching a provider", async () => {
  await assert.rejects(getLanguageModel("auto"), /must be resolved/);
});

test("anthropic models call the Anthropic API with the configured key", async () => {
  const req = await send("acme-claude");
  assert.equal(req.url, "https://api.anthropic.com/v1/messages");
  assert.equal(req.headers.get("x-api-key"), "sk-ant-test");
  assert.equal(req.body.model, "acme-claude");
});

test("anthropic-compatible models use their own base URL, headers, provider options and command-issued token", async () => {
  const req = await send("acme-proxy");
  assert.equal(req.url, "https://proxy.example.com/v1/messages");
  assert.equal(req.headers.get("x-api-key"), "proxy-token");
  assert.equal(req.headers.get("x-acme"), "1");
  assert.deepEqual(req.body.thinking, { type: "enabled", budget_tokens: 2048 });
});

test("an auth command runs once per five minutes and is re-run after the token expires", async () => {
  // Start past any token cached by earlier tests so this test owns the cache entry.
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 60 * 60 * 1000 });
  try {
    const runs = () => readFileSync(countFile, "utf8").trim().split("\n").length;
    await getLanguageModel("acme-proxy");
    const before = runs();
    await getLanguageModel("acme-proxy");
    mock.timers.tick(5 * 60 * 1000 - 1);
    await getLanguageModel("acme-proxy");
    assert.equal(runs(), before, "cached token is reused inside the TTL");
    mock.timers.tick(2);
    await getLanguageModel("acme-proxy");
    assert.equal(runs(), before + 1, "expired token re-runs the command");
  } finally {
    mock.timers.reset();
  }
});

test("a failing or empty auth command rejects with its stderr instead of sending an empty key", async () => {
  await assert.rejects(getLanguageModel("acme-proxy-fail"), /Auth command failed: denied/);
  await assert.rejects(getLanguageModel("acme-proxy-empty"), /returned an empty token/);
  assert.equal(requests.length, 0);
});

test("shared openai-compatible models fix the OpenRouter /api/v URL and forward routing and apiModelId", async () => {
  const req = await send("acme-router");
  assert.equal(req.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(req.headers.get("authorization"), "Bearer or-test");
  assert.equal(req.body.model, "acme/router-v2");
  assert.deepEqual(req.body.provider, { order: ["acme"], allow_fallbacks: false });
});

test("openai-compatible models with their own base URL use their token and drop OpenRouter routing", async () => {
  const req = await send("acme-direct");
  assert.equal(req.url, "https://llm.example.com/v1/chat/completions");
  assert.equal(req.headers.get("authorization"), "Bearer direct-token");
  assert.equal(req.body.model, "acme-direct");
  assert.equal("provider" in req.body, false);
});

test("autohub strips system messages, tags the user, and drops the autohub: prefix", async () => {
  const req = await send("autohub:acme-hub", { userName: "botley" });
  assert.equal(req.url, "https://hub.example.com/v1/chat/completions");
  assert.equal(req.headers.get("authorization"), "Bearer hub-test");
  assert.equal(req.body.model, "acme-hub");
  assert.equal(req.body.user, "botley");
  assert.deepEqual((req.body.messages as { role: string }[]).map((m) => m.role), ["user"]);

  requests = [];
  const anon = await send("autohub:acme-hub");
  assert.equal("user" in anon.body, false);
});

const MODES = [
  { id: "chat", name: "Chat" },
  { id: "plan", name: "Plan", prompt: "Break work into steps. Then confirm." },
];
const classifierPrompt = () => (requests[0].body.messages as { content: string }[])[0].content;

test("attached images go straight to the top tier without calling the classifier", async () => {
  const decision = await pickAutoModel("hi", { hasImages: true });
  assert.deepEqual(decision, { model: "acme-claude", reason: "image-attached", classifier: "regex", method: "regex" });
  assert.equal(requests.length, 0);
});

test("the flagged classifier's tier picks the configured tier model", async () => {
  reply.text = JSON.stringify({ tier: "top", reason: "architecture question" });
  const decision = await pickAutoModel("thanks");
  assert.deepEqual(decision, {
    model: "acme-claude", reason: "architecture question", classifier: "acme-judge", method: "llm",
    suggestedMode: undefined, modeConfidence: undefined,
  });
  assert.equal(requests[0].body.model, "acme-judge");
  assert.equal(requests[0].body.temperature, 0);
  assert.equal(requests[0].body.max_tokens, 160);
});

test("a suggested mode is kept only when it is one of the offered modes", async () => {
  reply.text = JSON.stringify({ tier: "mid", reason: "r", mode: "plan", mode_confidence: 0.9 });
  const kept = await pickAutoModel("lay out the steps", { availableModes: MODES, currentMode: "chat" });
  assert.equal(kept.model, "autohub:acme-hub");
  assert.equal(kept.suggestedMode, "plan");
  assert.equal(kept.modeConfidence, 0.9);
  assert.match(classifierPrompt(), /- plan: Break work into steps\n/);
  assert.match(classifierPrompt(), /Current mode: chat\. Stay sticky/);

  reply.text = JSON.stringify({ tier: "mid", reason: "r", mode: "deploy", mode_confidence: 0.99 });
  const unknown = await pickAutoModel("ship it", { availableModes: MODES });
  assert.equal(unknown.suggestedMode, undefined);
  assert.equal(unknown.modeConfidence, undefined);

  reply.text = JSON.stringify({ tier: "mid", reason: "r", mode: "plan", mode_confidence: 0.99 });
  const unoffered = await pickAutoModel("ship it");
  assert.equal(unoffered.suggestedMode, undefined);
});

test("malformed or out-of-schema classifier replies fall back to the regex router", async () => {
  const bad = [
    "not json",
    JSON.stringify({ tier: "ultra", reason: "r" }),
    JSON.stringify({ tier: "top", reason: "" }),
    JSON.stringify({ tier: "top", reason: "x".repeat(121) }),
    JSON.stringify({ tier: "top", reason: "r", mode: "plan", mode_confidence: 1.5 }),
  ];
  for (const text of bad) {
    reply.text = text;
    const decision = await pickAutoModel("thanks", { hasToolCalls: true, availableModes: MODES });
    assert.deepEqual(decision, pickAutoModelByRegex("thanks", true), text);
  }
});

test("a classifier HTTP error falls back to the regex router", async () => {
  reply.status = 400;
  const decision = await pickAutoModel("help me debug this");
  assert.deepEqual(decision, pickAutoModelByRegex("help me debug this", undefined));
  assert.equal(decision.method, "regex");
});

test("the classifier sees only the last 8 messages, whitespace-collapsed and capped at 800 chars", async () => {
  reply.text = JSON.stringify({ tier: "base", reason: "r" });
  const conversation = Array.from({ length: 10 }, (_, i) => ({
    role: (i % 2 ? "assistant" : "user") as "user" | "assistant",
    content: i === 9 ? `long\n\n  ${"y".repeat(900)}` : `msg-${i}`,
  }));
  await pickAutoModel("", { conversation, hasToolCalls: true });
  const prompt = classifierPrompt();
  assert.doesNotMatch(prompt, /msg-0|msg-1\b/);
  assert.match(prompt, /USER: msg-2\n/);
  assert.match(prompt, new RegExp(`ASSISTANT: long ${"y".repeat(795)}\\n`));
  assert.doesNotMatch(prompt, new RegExp("y".repeat(796)));
  assert.match(prompt, /Latest user message:\n\(empty\)/);
  assert.match(prompt, /already has active or recent tool calls/);
});
