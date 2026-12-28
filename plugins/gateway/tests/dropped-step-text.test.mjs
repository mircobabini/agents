import { test } from "node:test";
import assert from "node:assert/strict";
import { generateText, jsonSchema, stepCountIs, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  DROPPED_STEP_TEXT_MIN_CHARS,
  recoverDroppedStepText,
} from "../src/runtime/turn-handler.js";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const ANSWER = [
  "Three things the article skips.",
  "1. The benchmark hands the agent the question, so it measures retrieval, not recall.",
  "2. Search cost lands on every turn and grows with the log.",
  "3. An immutable log can't forget, which is a problem for deletion requests.",
].join("\n");
const CONFIRMATION = "Stored my take for next time.";

const store_memory = tool({
  description: "Store a memory.",
  inputSchema: jsonSchema({ type: "object", properties: { content: { type: "string" } }, required: ["content"] }),
  execute: async ({ content }) => ({ ok: true, stored: content }),
});

function callStep(text, { name = "store_memory", output = { ok: true, stored: "x" } } = {}) {
  return {
    text,
    toolCalls: [{ toolCallId: "c", toolName: name, input: {} }],
    toolResults: [{ toolCallId: "c", toolName: name, output }],
  };
}

const finalStep = (text) => ({ text, toolCalls: [], toolResults: [] });

function storeTurn(extra = {}) {
  return { text: CONFIRMATION, steps: [callStep("", { name: "read_url", output: "page" }), callStep(ANSWER), finalStep(CONFIRMATION)], ...extra };
}

test("answer written next to a successful store_memory call is recovered", () => {
  const events = [];
  const out = recoverDroppedStepText(storeTurn(), { log: (event, data) => events.push({ event, data }) });
  assert.equal(out.text, `${ANSWER}\n\n${CONFIRMATION}`);
  assert.deepEqual(out.droppedStepText, { step: 1, chars: ANSWER.length });
  assert.equal(events[0].event, "dropped_step_text_recovered");
});

test("empty final text falls back to the earlier answer alone", () => {
  const out = recoverDroppedStepText({ text: "", steps: [callStep(ANSWER), finalStep("")] });
  assert.equal(out.text, ANSWER);
});

test("a full final answer is left alone", () => {
  const finalAnswer = `${ANSWER}\nPlus a fourth point about provenance.`;
  const result = { text: finalAnswer, steps: [callStep(ANSWER), finalStep(finalAnswer)] };
  assert.equal(recoverDroppedStepText(result), result);
});

test("short text before store_memory is not posted", () => {
  const result = { text: "Done.", steps: [callStep("Saving that."), finalStep("Done.")] };
  assert.ok("Saving that.".length < DROPPED_STEP_TEXT_MIN_CHARS);
  assert.equal(recoverDroppedStepText(result), result);
});

test("long text before a non-memory tool is not posted", () => {
  for (const name of ["read_file", "run_command", "search_code"]) {
    const result = { text: "Done.", steps: [callStep(ANSWER, { name, output: "out" }), finalStep("Done.")] };
    assert.equal(recoverDroppedStepText(result), result, name);
  }
});

test("a step mixing store_memory with another tool is not posted", () => {
  const mixed = {
    text: ANSWER,
    toolCalls: [{ toolCallId: "a", toolName: "store_memory", input: {} }, { toolCallId: "b", toolName: "read_file", input: {} }],
    toolResults: [{ toolCallId: "a", toolName: "store_memory", output: { ok: true } }, { toolCallId: "b", toolName: "read_file", output: "x" }],
  };
  const result = { text: "Done.", steps: [mixed, finalStep("Done.")] };
  assert.equal(recoverDroppedStepText(result), result);
});

test("text in a non-adjacent earlier step is not posted", () => {
  const result = { text: "Done.", steps: [callStep(ANSWER), callStep(""), finalStep("Done.")] };
  assert.equal(recoverDroppedStepText(result), result);
});

test("a failed store_memory is not posted", () => {
  const failed = { text: "Done.", steps: [callStep(ANSWER, { output: { ok: false, stored: null } }), finalStep("Done.")] };
  assert.equal(recoverDroppedStepText(failed), failed);
  const blocked = { text: "Done.", steps: [callStep(ANSWER, { output: "Blocked: repeated call" }), finalStep("Done.")] };
  assert.equal(recoverDroppedStepText(blocked), blocked);
  const errored = callStep(ANSWER);
  errored.toolResults = [];
  errored.content = [{ type: "text", text: ANSWER }, { type: "tool-error", toolCallId: "c", toolName: "store_memory", error: "boom" }];
  const withError = { text: "Done.", steps: [errored, finalStep("Done.")] };
  assert.equal(recoverDroppedStepText(withError), withError);
});

test("a result the markup-leak recovery already rewrote is left alone", () => {
  for (const action of ["retry", "finalize", "scrub"]) {
    const result = storeTurn({ toolMarkup: { detected: true, action } });
    assert.equal(recoverDroppedStepText(result), result, action);
  }
});

test("a final step with tool calls and empty text is left for empty-response recovery", () => {
  const cutoff = { text: "", toolCalls: [{ toolCallId: "d", toolName: "read_url", input: {} }], toolResults: [] };
  const result = { text: "", steps: [callStep(ANSWER), cutoff] };
  assert.equal(recoverDroppedStepText(result), result);
});

test("voice replies and wind-down phases are suppressed", () => {
  const voice = storeTurn();
  assert.equal(recoverDroppedStepText(voice, { context: { replyMode: "voice" } }), voice);
  for (const conversationPhase of ["winding-down", "should-end"]) {
    const result = storeTurn();
    assert.equal(recoverDroppedStepText(result, { context: { conversationPhase } }), result, conversationPhase);
  }
  const active = recoverDroppedStepText(storeTurn(), { context: { replyMode: "text", conversationPhase: "active" } });
  assert.equal(active.text, `${ANSWER}\n\n${CONFIRMATION}`);
});

test("single-step turns and timeouts are untouched", () => {
  const single = { text: "Hi.", steps: [finalStep("Hi.")] };
  assert.equal(recoverDroppedStepText(single), single);
  const timedOut = storeTurn({ finishReason: "timeout" });
  assert.equal(recoverDroppedStepText(timedOut), timedOut);
});

test("earlier text with raw tool-call markup is never posted", () => {
  const markup = `${ANSWER}\n<tool_call>{"name":"store_memory"}</tool_call>`;
  const result = { text: "ok", steps: [callStep(markup), finalStep("ok")] };
  assert.equal(recoverDroppedStepText(result), result);
});

test("AI SDK drops the earlier step's text and recovery restores it", async () => {
  let calls = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          content: [
            { type: "text", text: ANSWER },
            { type: "tool-call", toolCallId: "c1", toolName: "store_memory", input: JSON.stringify({ content: "take" }) },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: USAGE,
          warnings: [],
        };
      }
      return { content: [{ type: "text", text: CONFIRMATION }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
    },
  });
  const result = await generateText({ model, tools: { store_memory }, stopWhen: stepCountIs(5), prompt: "thoughts on this article?" });
  assert.equal(result.text, CONFIRMATION);
  const out = recoverDroppedStepText(result);
  assert.equal(out.text, `${ANSWER}\n\n${CONFIRMATION}`);
});

test("system prompt says the reply comes after tools and memory writes are not announced", () => {
  const prompt = buildSystemPromptParts({
    config: { identity: { assistant_name: "Botley" }, deployment: { name: "test" } },
    context: { platform: "slack", permissionLevel: "chat", userName: "Sam", workspace: "acme" },
    profile: null,
    memories: [],
    history: [],
  }).stable;
  assert.match(prompt, /Your message after the last tool call is your reply/);
  assert.match(prompt, /Storing a memory is housekeeping, never the reply/);
  assert.match(prompt, /don't say you stored or saved a memory unless they asked you to remember something/);
  assert.doesNotMatch(prompt, /noted, or logged/);
});
