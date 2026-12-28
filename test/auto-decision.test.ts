import assert from "node:assert/strict";
import test from "node:test";
import { buildAutoTierDecisionRequest, parseAutoTierAnswers } from "../lib/auto-decision.ts";

const TIERS = { base: "model-base", mid: "model-mid", top: "model-top" };
const MODES = [
  { id: "chat", name: "Chat" },
  { id: "write", name: "Write", prompt: "e.g. long-form drafts" },
  { id: "code", name: "Code", prompt: "Write and debug code. Prefer small diffs." },
];

test("auto tier request carries conversation, tier models, tool loop, and modes", () => {
  const { state, questions } = buildAutoTierDecisionRequest("ok can you dig into that", "USER: checkout hangs", {
    tierModels: TIERS,
    hasToolCalls: true,
    modes: MODES,
    currentMode: "chat",
  });
  assert.deepEqual(state.tier_models, TIERS);
  assert.deepEqual(state.input, { recent_conversation: "USER: checkout hangs", latest_user_message: "ok can you dig into that" });
  assert.match(String(state.tool_loop), /active or recent tool calls/);
  assert.match(String(state.task), /lowest tier/);
  assert.deepEqual(Object.keys(questions.tier.criteria), ["base", "mid", "top"]);
  assert.deepEqual(questions.mode?.criteria, { chat: "Chat", write: "Write", code: "Write and debug code" });
});

test("auto tier request omits the mode question when no modes are offered", () => {
  const { questions } = buildAutoTierDecisionRequest("hi", "", { tierModels: TIERS });
  assert.equal(questions.mode, undefined);
});

test("parses tier and a configured mode with its probability", () => {
  const parsed = parseAutoTierAnswers({
    tier: { type: "choice", choice: "top" },
    mode: { type: "choice", choice: "code", probabilities: { chat: 0.05, write: 0.05, code: 0.9 } },
  }, MODES);
  assert.deepEqual(parsed, { tier: "top", suggestedMode: "code", modeConfidence: 0.9 });
});

test("drops unknown modes and rejects unusable tiers", () => {
  const parsed = parseAutoTierAnswers({ tier: { type: "choice", choice: "base" }, mode: { type: "choice", choice: "admin" } }, MODES);
  assert.deepEqual(parsed, { tier: "base", suggestedMode: undefined, modeConfidence: undefined });
  assert.throws(() => parseAutoTierAnswers({ tier: { type: "choice", choice: "ultra" } }, MODES), /No tier/);
  assert.throws(() => parseAutoTierAnswers({}, MODES), /No tier/);
});
