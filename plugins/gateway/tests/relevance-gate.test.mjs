import test from "node:test";
import assert from "node:assert/strict";
import { MockLanguageModelV3 } from "ai/test";
import { evaluateRelevanceGate } from "../src/runtime/relevance-gate.js";

const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const quiet = { log() {}, warn() {} };
const history = [{ role: "user", content: "how do I reset my acme password?" }];
const arrived = [{ user_name: "botley", content: "use the forgot-password link" }];

// Model stub that replies with `reply` (or throws it) and records each prompt it saw.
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
  return evaluateRelevanceGate({
    model,
    messages: history,
    draftText: "Click Settings, then Reset.",
    newMessages: arrived,
    threadId: "t1",
    logger: quiet,
    ...overrides,
  });
}

function promptText(prompt) {
  return prompt
    .flatMap((m) => (Array.isArray(m.content) ? m.content : [{ text: m.content }]))
    .map((p) => p.text ?? "")
    .join("\n");
}

test("no new messages, empty history, or empty draft posts the original without calling the model", async () => {
  const { model, prompts } = stubModel("SKIP");
  for (const overrides of [{ newMessages: [] }, { newMessages: undefined }, { messages: [] }, { draftText: "" }]) {
    const out = await gate(model, overrides);
    assert.equal(out.action, "post_original");
  }
  assert.equal(prompts.length, 0);
});

test("POST_ORIGINAL token keeps the draft untouched", async () => {
  const { model } = stubModel("  POST_ORIGINAL  ");
  assert.deepEqual(await gate(model), { action: "post_original", text: "Click Settings, then Reset." });
});

test("SKIP token drops the reply", async () => {
  const { model } = stubModel("SKIP");
  assert.deepEqual(await gate(model), { action: "skip", text: "" });
});

test("any other text is a trimmed revision, even if it mentions SKIP later", async () => {
  const { model } = stubModel("\n Botley is right: use the forgot-password link. SKIP the settings page.\n");
  assert.deepEqual(await gate(model), {
    action: "post_revised",
    text: "Botley is right: use the forgot-password link. SKIP the settings page.",
  });
});

test("tokens only count at the start of the reply and on a word boundary", async () => {
  assert.equal((await gate(stubModel("SKIPPING ahead, here is the answer").model)).action, "post_revised");
  assert.equal((await gate(stubModel("I would POST_ORIGINAL").model)).action, "post_revised");
});

test("empty model output fails open to the original draft", async () => {
  const { model } = stubModel("   ");
  assert.equal((await gate(model)).action, "post_original");
});

test("a model error fails open to the original draft and warns", async () => {
  const warnings = [];
  const { model } = stubModel(new Error("provider 529"));
  const out = await gate(model, { logger: { log() {}, warn: (m) => warnings.push(m) } });
  assert.deepEqual(out, { action: "post_original", text: "Click Settings, then Reset." });
  assert.match(warnings[0], /provider 529/);
});

test("the check extends the same conversation with the full draft and labelled new messages", async () => {
  const { model, prompts } = stubModel("POST_ORIGINAL");
  await gate(model, {
    newMessages: [...arrived, { content: { blocks: ["structured"] } }],
  });
  const prompt = prompts[0];
  assert.equal(prompt.at(-3).role, "user");
  assert.equal(prompt.at(-2).role, "assistant");
  assert.match(promptText([prompt.at(-2)]), /Click Settings, then Reset\./);
  const check = promptText([prompt.at(-1)]);
  assert.match(check, /2 new message\(s\)/);
  assert.match(check, /\[botley\]: use the forgot-password link/);
  assert.match(check, /\[\?\]: \{"blocks":\["structured"\]\}/);
});

test("drafts over 4000 chars are truncated inside the check but kept whole as the assistant turn", async () => {
  const { model, prompts } = stubModel("POST_ORIGINAL");
  const longDraft = "a".repeat(4000) + "TAIL";
  const out = await gate(model, { draftText: longDraft });
  assert.equal(out.text, longDraft);
  assert.match(promptText([prompts[0].at(-2)]), /TAIL/);
  const check = promptText([prompts[0].at(-1)]);
  assert.match(check, /a{4000}\n\.\.\.\(truncated\)/);
  assert.doesNotMatch(check, /TAIL/);
});
