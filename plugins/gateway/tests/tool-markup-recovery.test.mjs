import { test } from "node:test";
import assert from "node:assert/strict";
import { generateText, jsonSchema, stepCountIs, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  buildToolMarkupFinalizationMessages,
  containsToolCallMarkup,
  recoverToolMarkupLeak,
  scrubModelArtifacts,
  TOOL_MARKUP_RETRY_NOTE,
} from "../src/runtime/turn-handler.js";

const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

// Shape of the leak: DeepSeek DSML with the call written as reply text.
const DSML_LEAK = [
  "<｜DSML｜ calls>",
  "<｜DSML｜ invoke name=\"run_command\">",
  "<｜DSML｜ parameter name=\"command\" string=\"true\">ls /tmp | head -5</｜DSML｜ parameter>",
  "</｜DSML｜ invoke>",
  "</｜DSML｜ calls>",
].join("\n");

const WELL_FORMED_DSML = [
  "Checking now.",
  "<｜DSML｜function_calls>",
  "<｜DSML｜invoke name=\"lookup\">",
  "<｜DSML｜parameter name=\"q\" string=\"true\">x</｜DSML｜parameter>",
  "</｜DSML｜invoke>",
  "</｜DSML｜function_calls>",
].join("\n");

function step(i) {
  return {
    toolCalls: [{ toolCallId: `c${i}`, toolName: "run_command", input: { command: `echo ${i}` } }],
    toolResults: [{ toolCallId: `c${i}`, toolName: "run_command", output: `out ${i}` }],
  };
}

test("containsToolCallMarkup flags DSML, DeepSeek tokens and bare call blocks", () => {
  assert.equal(containsToolCallMarkup(DSML_LEAK), true);
  assert.equal(containsToolCallMarkup(WELL_FORMED_DSML), true);
  assert.equal(containsToolCallMarkup("<|DSML|function_calls>"), true);
  assert.equal(containsToolCallMarkup("<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function"), true);
  assert.equal(containsToolCallMarkup("<function_calls>\n<invoke name=\"x\">"), true);
  assert.equal(containsToolCallMarkup("Done. The job is scheduled for 5:40 PM."), false);
  // Quoting generic syntax in code is fine.
  assert.equal(containsToolCallMarkup("Use this:\n```xml\n<invoke name=\"x\">\n```"), false);
  assert.equal(containsToolCallMarkup("The `<tool_call>` tag is Qwen's."), false);
});

test("scrubModelArtifacts strips DSML blocks, stray DSML tags and fullwidth special tokens", () => {
  assert.equal(scrubModelArtifacts(DSML_LEAK), "");
  assert.equal(scrubModelArtifacts(WELL_FORMED_DSML), "Checking now.");
  assert.equal(scrubModelArtifacts("Answer.<｜end▁of▁sentence｜>"), "Answer.");
  assert.equal(scrubModelArtifacts("Before.\n<function_calls><invoke name=\"x\"></invoke></function_calls>\nAfter."), "Before.\n\nAfter.");
  // Unclosed block: everything after the opener is the call, not reply.
  assert.equal(scrubModelArtifacts("Let me look.\n<｜DSML｜function_calls>\n<｜DSML｜invoke name=\"x\">"), "Let me look.");
  // Fenced example of generic markup survives.
  const fenced = "Example:\n```\n<function_calls>\n</function_calls>\n```";
  assert.equal(scrubModelArtifacts(fenced), fenced);
});

test("clean results pass through untouched", async () => {
  const result = { text: "All done.", steps: [step(1)] };
  let called = false;
  const out = await recoverToolMarkupLeak(result, { maxToolSteps: 5, retry: async () => { called = true; }, finalize: async () => { called = true; } });
  assert.equal(out, result);
  assert.equal(called, false);
});

test("leak at the step cap skips the retry and finalizes tools-off", async () => {
  const steps = Array.from({ length: 25 }, (_, i) => step(i));
  const events = [];
  let retried = false;
  let finalizeArgs = null;
  const out = await recoverToolMarkupLeak({ text: DSML_LEAK, steps, finishReason: "stop" }, {
    maxToolSteps: 25,
    log: (event, details) => events.push({ event, ...details }),
    retry: async () => { retried = true; return { text: "x", steps: [] }; },
    finalize: async (finalSteps, opts) => {
      finalizeArgs = { count: finalSteps.length, ...opts };
      return { text: "I checked 25 things; the last lookup didn't run. Left: send the DM." };
    },
  });
  assert.equal(retried, false);
  assert.deepEqual(finalizeArgs, { count: 25, hitStepCap: true });
  assert.equal(out.text, "I checked 25 things; the last lookup didn't run. Left: send the DM.");
  assert.equal(out.steps.length, 25);
  assert.deepEqual(out.toolMarkup, { detected: true, action: "finalize" });
  assert.deepEqual(events.map((e) => e.event), ["tool_markup_leak", "tool_markup_recovered"]);
  assert.equal(events[0].hitStepCap, true);
});

test("leak below the cap retries once and merges the retry's steps", async () => {
  const out = await recoverToolMarkupLeak({ text: DSML_LEAK, steps: [step(1), step(2)], finishReason: "stop" }, {
    maxToolSteps: 10,
    retry: async () => ({ text: "Found it: three files.", steps: [step(3), { toolCalls: [], toolResults: [] }] }),
    finalize: async () => { throw new Error("should not finalize"); },
  });
  assert.equal(out.text, "Found it: three files.");
  assert.equal(out.steps.length, 4);
  assert.equal(out.toolMarkup.action, "retry");
});

test("retry that leaks again falls through to the tools-off finalize", async () => {
  let finalizedWith = null;
  const out = await recoverToolMarkupLeak({ text: DSML_LEAK, steps: [step(1)], finishReason: "stop" }, {
    maxToolSteps: 10,
    retry: async () => ({ text: WELL_FORMED_DSML, steps: [step(2)] }),
    finalize: async (steps, opts) => { finalizedWith = { n: steps.length, ...opts }; return { text: "Ran two commands; nothing else ran." }; },
  });
  assert.deepEqual(finalizedWith, { n: 2, hitStepCap: false });
  assert.equal(out.text, "Ran two commands; nothing else ran.");
  assert.equal(out.toolMarkup.action, "finalize");
});

test("when retry and finalize both fail the markup is still scrubbed", async () => {
  const out = await recoverToolMarkupLeak({ text: `Partial answer.\n${DSML_LEAK}`, steps: [step(1)], finishReason: "stop" }, {
    maxToolSteps: 10,
    retry: async () => { throw new Error("provider down"); },
    finalize: async () => ({ text: DSML_LEAK }),
  });
  assert.equal(out.text, "Partial answer.");
  assert.equal(out.toolMarkup.action, "scrub");
});

test("timed-out results are left to the timeout finalize", async () => {
  const result = { text: DSML_LEAK, steps: [], finishReason: "timeout" };
  assert.equal(await recoverToolMarkupLeak(result, { maxToolSteps: 5 }), result);
});

test("finalization prompt says what to report and that the call never ran", () => {
  const msgs = buildToolMarkupFinalizationMessages({ messages: [{ role: "user", content: "hi" }], toolSummary: "run_command: ok", hitStepCap: true });
  assert.equal(msgs.length, 2);
  assert.match(msgs[1].content, /tool-step limit/);
  assert.match(msgs[1].content, /what is still left/);
  assert.match(msgs[1].content, /run_command: ok/);
  assert.match(TOOL_MARKUP_RETRY_NOTE, /tool-calling interface/);
});

test("end to end: a DSML text step after a real tool step recovers through a tools-on retry", async () => {
  const lookup = tool({
    description: "look something up",
    inputSchema: jsonSchema({ type: "object", properties: { q: { type: "string" } } }),
    execute: async ({ q }) => `hit for ${q}`,
  });
  let calls = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      calls += 1;
      const lastUser = [...prompt].reverse().find((m) => m.role === "user");
      const nudged = JSON.stringify(lastUser?.content || "").includes("raw tool-call markup");
      if (calls === 1) {
        return { content: [{ type: "tool-call", toolCallId: "c1", toolName: "lookup", input: JSON.stringify({ q: "a" }) }], finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: USAGE, warnings: [] };
      }
      if (!nudged) {
        return { content: [{ type: "text", text: DSML_LEAK }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
      }
      return { content: [{ type: "text", text: "Lookup a returned a hit." }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
    },
  });
  let lastStepMessages = null;
  const base = { model, tools: { lookup }, stopWhen: stepCountIs(5), prepareStep: ({ messages }) => { lastStepMessages = messages; return {}; } };
  const first = await generateText({ ...base, prompt: "find a" });
  assert.equal(containsToolCallMarkup(first.text), true);
  const out = await recoverToolMarkupLeak(first, {
    maxToolSteps: 5,
    retry: (prior) => generateText({ ...base, messages: [...lastStepMessages, { role: "user", content: TOOL_MARKUP_RETRY_NOTE }], stopWhen: stepCountIs(5 - prior.steps.length) }),
  });
  assert.equal(out.text, "Lookup a returned a hit.");
  assert.equal(out.toolMarkup.action, "retry");
  assert.equal(calls, 3);
});
