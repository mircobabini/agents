import test from "node:test";
import assert from "node:assert/strict";
import { MockLanguageModelV3 } from "ai/test";
import { evaluateMentionReplyGate, isNoReplyToken } from "../src/runtime/mention-reply-gate.js";

const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const quiet = { log() {}, warn() {} };
const history = [{ role: "user", content: "@Mac do you think this looks like @Botley? https://example.com" }];

function stubModel(reply) {
  const prompts = [];
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      prompts.push(prompt);
      if (reply instanceof Error) throw reply;
      return {
        content: [{ type: "text", text: reply }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: USAGE,
        warnings: [],
      };
    },
  });
  return { model, prompts };
}

function gate(model, overrides = {}) {
  return evaluateMentionReplyGate({
    model,
    messages: history,
    draftText: "That one is for Mac — leaving it to him.",
    assistantName: "Botley",
    userName: "Jason",
    threadId: "t1",
    logger: quiet,
    ...overrides,
  });
}

test("isNoReplyToken matches only standalone [NO_REPLY] / NO_REPLY", () => {
  for (const token of ["[NO_REPLY]", "NO_REPLY", "  [no_reply]\n", "no_reply"]) {
    assert.equal(isNoReplyToken(token), true, token);
  }
  for (const text of ["", "   ", "Say [NO_REPLY] if silent", "[NO_REPLY] extra", "Leaving it to Mac."]) {
    assert.equal(isNoReplyToken(text), false, text);
  }
});

test("empty history or empty draft fails open without calling the model", async () => {
  const { model, prompts } = stubModel("SKIP");
  for (const overrides of [{ messages: [] }, { messages: undefined }, { draftText: "" }]) {
    assert.deepEqual(await gate(model, overrides), { action: "post" });
  }
  assert.equal(prompts.length, 0);
});

test("POST token posts and SKIP token skips", async () => {
  assert.deepEqual(await gate(stubModel("POST").model), { action: "post" });
  assert.deepEqual(await gate(stubModel("  skip  ").model), { action: "skip" });
});

test("empty output or provider errors fail open to post", async () => {
  const warnings = [];
  assert.deepEqual(await gate(stubModel("   ").model), { action: "post" });
  assert.deepEqual(
    await gate(stubModel(new Error("provider 529")).model, { logger: { log() {}, warn: (m) => warnings.push(m) } }),
    { action: "post" },
  );
  assert.match(warnings[0], /provider 529/);
});

test("words like SKIPPING do not trigger skip on word boundary", async () => {
  assert.deepEqual(await gate(stubModel("SKIPPING").model), { action: "post" });
});

test("extends conversation with draftText and asks whether userName wanted a reply from assistantName", async () => {
  const { model, prompts } = stubModel("POST");
  await gate(model, { draftText: "Looks good to me!" });
  assert.equal(prompts.length, 1);
  const text = prompts[0]
    .flatMap((m) => (Array.isArray(m.content) ? m.content : [{ text: m.content }]))
    .map((p) => p.text ?? "")
    .join("\n");
  assert.match(text, /Looks good to me!/);
  assert.match(text, /Jason/);
  assert.match(text, /Botley/);
});
