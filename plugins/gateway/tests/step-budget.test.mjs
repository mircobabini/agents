import { test } from "node:test";
import assert from "node:assert/strict";
import { generateText, jsonSchema, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  createStepBudget,
  EXTEND_TURN_TOOL,
  FINAL_STEP_NOTE,
  resolveStepBudgetConfig,
} from "../src/runtime/step-budget.js";
import { describeEmptyTurn } from "../src/runtime/turn-handler.js";

const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const lookup = tool({
  description: "lookup",
  inputSchema: jsonSchema({ type: "object", properties: { q: { type: "string" } } }),
  execute: async ({ q }) => `hit ${q}`,
});

// Calls `lookup` whenever tools are offered; writes text only when none are.
function stubbornModel(calls, { extendOnStep = null } = {}) {
  let n = 0;
  return new MockLanguageModelV3({
    doGenerate: async (options) => {
      const step = n++;
      const toolNames = (options.tools || []).map((t) => t.name);
      const last = options.prompt[options.prompt.length - 1];
      const lastText = Array.isArray(last?.content) ? last.content.map((p) => p.text || "").join("") : String(last?.content || "");
      calls.push({ step, toolNames, toolChoice: options.toolChoice?.type, lastText });
      if (!toolNames.length) {
        return { content: [{ type: "text", text: "Recap: found hits, nothing left." }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
      }
      const name = step === extendOnStep && toolNames.includes(EXTEND_TURN_TOOL) ? EXTEND_TURN_TOOL : "lookup";
      const input = name === EXTEND_TURN_TOOL
        ? JSON.stringify({ progress: "looked up a few things", remaining: "two more lookups" })
        : JSON.stringify({ q: `q${step}` });
      return {
        content: [{ type: "tool-call", toolCallId: `c${step}`, toolName: name, input }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: USAGE,
        warnings: [],
      };
    },
  });
}

function run(budget, model) {
  const tools = budget.withTools({ lookup });
  const toolNames = Object.keys(tools);
  return generateText({
    model,
    tools,
    messages: [{ role: "user", content: "dig" }],
    stopWhen: budget.stopWhen,
    prepareStep: ({ messages, stepNumber }) => budget.prepare({ stepNumber, messages, toolNames }),
  });
}

test("resolveStepBudgetConfig is opt-in and inert by default", () => {
  const config = resolveStepBudgetConfig({ loop: { max_tool_steps: 25, extension_steps: 10 } });
  assert.equal(config.reserveFinalStep, false);
  assert.equal(config.warningSteps, 0);
  assert.equal(config.extensionSteps, 0);
  const budget = createStepBudget(config);
  assert.deepEqual(budget.prepare({ stepNumber: 24, messages: [], toolNames: ["lookup"] }), {});
  assert.deepEqual(budget.withTools({ lookup }), { lookup });
});

test("reserved final step strips tools so a stubborn model must write a reply", async () => {
  const calls = [];
  const budget = createStepBudget(resolveStepBudgetConfig({ loop: { max_tool_steps: 5, reserve_final_step: true, wrap_up_warning_steps: 2 } }));
  const result = await run(budget, stubbornModel(calls));
  assert.equal(result.steps.length, 5);
  assert.equal(result.text, "Recap: found hits, nothing left.");
  assert.deepEqual(calls[4].toolNames, []);
  assert.equal(calls[4].lastText, FINAL_STEP_NOTE);
  assert.match(calls[2].lastText, /2 tool steps left/);
  assert.match(calls[3].lastText, /1 tool step left/);
  assert.equal(calls[1].lastText.includes("Turn budget"), false);
});

test("extend_turn is hidden until the countdown, grants once, and raises the cap", async () => {
  const calls = [];
  const logs = [];
  const budget = createStepBudget(
    resolveStepBudgetConfig({ loop: { max_tool_steps: 5, reserve_final_step: true, wrap_up_warning_steps: 2, extension_steps: 3 } }),
    { log: (event, data) => logs.push([event, data]) },
  );
  const result = await run(budget, stubbornModel(calls, { extendOnStep: 2 }));
  assert.equal(calls[0].toolNames.includes(EXTEND_TURN_TOOL), false);
  assert.equal(calls[2].toolNames.includes(EXTEND_TURN_TOOL), true);
  assert.equal(budget.cap, 8);
  assert.equal(result.steps.length, 8);
  assert.deepEqual(calls[7].toolNames, []);
  // Spent: never offered again in the second countdown.
  assert.equal(calls[6].toolNames.includes(EXTEND_TURN_TOOL), false);
  assert.equal(logs.filter(([e]) => e === "turn_extended").length, 1);
  assert.equal(budget.state.progress[0].remaining, "two more lookups");
});

test("describeEmptyTurn carries the last extend_turn progress note", () => {
  const steps = Array.from({ length: 5 }, () => ({ toolCalls: [{ toolName: "lookup" }], toolResults: [] }));
  const text = describeEmptyTurn({ steps }, 5, [{ progress: "saved the memory", remaining: "notify the other agents" }]);
  assert.match(text, /Progress so far: saved the memory/);
  assert.match(text, /Still left: notify the other agents/);
});
