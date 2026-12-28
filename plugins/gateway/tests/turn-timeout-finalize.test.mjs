import { test } from "node:test";
import assert from "node:assert/strict";
import { generateText, jsonSchema, stepCountIs, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  buildTimeoutFinalizationMessages,
  buildTurnTimeoutReply,
  collectToolsUsed,
  runWithTurnTimeout,
  shouldVerifyTurn,
  summarizeToolResults,
} from "../src/runtime/turn-handler.js";
import {
  DEFAULT_FINALIZE_TIMEOUT_MS,
  findTurnBudgetOverruns,
  MAX_FINALIZE_TIMEOUT_MS,
  resolveFinalizeTimeoutMs,
  warnOnTurnBudgets,
} from "../src/runtime/turn-budget.js";

const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function namedError(name, message) {
  const error = new Error(message);
  error.name = name;
  return error;
}

function lookupStep(index) {
  return {
    toolCalls: [{ toolCallId: `call-${index}`, toolName: "lookup", input: { q: `q${index}` } }],
    toolResults: [{ toolCallId: `call-${index}`, toolName: "lookup", output: `hit ${index}` }],
  };
}

// A model that keeps calling `lookup` until the turn's abort signal fires on
// the given step, the way a slow model burns through the turn budget.
function slowToolLoopModel({ hangOnCall }) {
  let calls = 0;
  return new MockLanguageModelV3({
    doGenerate: async ({ abortSignal }) => {
      calls += 1;
      if (calls >= hangOnCall) {
        await new Promise((resolve, reject) => {
          if (abortSignal?.aborted) return reject(abortSignal.reason);
          abortSignal?.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
        });
      }
      return {
        content: [{ type: "tool-call", toolCallId: `call-${calls}`, toolName: "lookup", input: JSON.stringify({ q: `q${calls}` }) }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: USAGE,
        warnings: [],
      };
    },
  });
}

test("timeout with completed tool steps keeps the steps and returns the finalization answer", async () => {
  let executions = 0;
  const lookup = tool({
    description: "look something up",
    inputSchema: jsonSchema({ type: "object", properties: { q: { type: "string" } } }),
    execute: async ({ q }) => {
      executions += 1;
      return `result for ${q}`;
    },
  });
  const completedSteps = [];
  const events = [];
  let finalizeSteps = null;
  // AbortSignal.timeout() uses an unref'd timer; a ref'd one keeps the loop alive until it fires.
  const keepAlive = setInterval(() => {}, 50);
  const result = await runWithTurnTimeout(
    () => generateText({
      model: slowToolLoopModel({ hangOnCall: 3 }),
      prompt: "find it",
      tools: { lookup },
      stopWhen: stepCountIs(10),
      timeout: 300,
      onStepFinish: (step) => { completedSteps.push(step); },
    }),
    {
      acl: {},
      timeoutMs: 300,
      completedSteps,
      log: (event, details) => events.push({ event, ...details }),
      finalize: async (steps) => {
        finalizeSteps = steps;
        return { text: "Found two hits; the third lookup did not finish.", usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
  ).finally(() => clearInterval(keepAlive));

  assert.equal(result.text, "Found two hits; the third lookup did not finish.");
  assert.equal(result.finishReason, "timeout");
  assert.equal(result.finalized, true);
  assert.equal(result.steps.length, 2);
  assert.equal(finalizeSteps.length, 2);
  assert.deepEqual(collectToolsUsed(result), ["lookup"]);
  assert.match(summarizeToolResults(result), /result for q1/);
  assert.match(summarizeToolResults(result), /result for q2/);
  // Finalization never re-runs tools.
  assert.equal(executions, 2);
  assert.deepEqual(events.map((entry) => entry.event), ["turn_timeout", "turn_timeout_finalized"]);
  assert.equal(events[0].completedSteps, 2);
});

test("finalization failure falls back to the canned timeout reply but keeps the steps", async () => {
  const events = [];
  const result = await runWithTurnTimeout(
    async () => { throw namedError("TimeoutError", "The operation was aborted due to timeout"); },
    {
      acl: { loop: { turn_timeout_reply: "Configured timeout reply." } },
      timeoutMs: 10000,
      completedSteps: [lookupStep(1), lookupStep(2)],
      log: (event, details) => events.push({ event, ...details }),
      finalize: async () => { throw namedError("TimeoutError", "finalize timed out"); },
    },
  );
  assert.equal(result.text, "Configured timeout reply.");
  assert.equal(result.finalized, false);
  assert.equal(result.steps.length, 2);
  assert.deepEqual(collectToolsUsed(result), ["lookup"]);
  assert.deepEqual(events.map((entry) => entry.event), ["turn_timeout", "turn_timeout_finalize_failed"]);
  assert.equal(events[1].reason, "error");
});

test("an empty finalization reply also falls back to the canned timeout reply", async () => {
  const result = await runWithTurnTimeout(
    async () => { throw namedError("TimeoutError", "timeout"); },
    { completedSteps: [lookupStep(1)], finalize: async () => ({ text: "   " }) },
  );
  assert.equal(result.text, buildTurnTimeoutReply());
  assert.equal(result.finalized, false);
});

test("timeout without tool results skips finalization", async () => {
  let called = false;
  const result = await runWithTurnTimeout(
    async () => { throw namedError("TimeoutError", "timeout"); },
    {
      completedSteps: [{ toolCalls: [], toolResults: [], text: "thinking" }],
      finalize: async () => { called = true; return { text: "should not run" }; },
    },
  );
  assert.equal(called, false);
  assert.equal(result.text, buildTurnTimeoutReply());
  assert.equal(result.steps.length, 1);
});

test("timeout result is a snapshot of the completed steps", async () => {
  const completedSteps = [lookupStep(1)];
  const result = await runWithTurnTimeout(
    async () => { throw namedError("TimeoutError", "timeout"); },
    { completedSteps },
  );
  completedSteps.push(lookupStep(2));
  assert.equal(result.steps.length, 1);
});

test("finalization request carries the tool evidence and no tools", () => {
  const messages = buildTimeoutFinalizationMessages({
    messages: [{ role: "user", content: "find it" }],
    toolSummary: "lookup: hit 1",
  });
  assert.equal(messages.length, 2);
  const last = messages.at(-1);
  assert.equal(last.role, "user");
  assert.match(last.content, /Time's up/);
  assert.match(last.content, /lookup: hit 1/);
  assert.match(last.content, /incomplete/);
});

test("timeouts skip the verification pass and regen", () => {
  const verificationConfig = { enabled: true, mode: "on" };
  const timeoutReply = buildTurnTimeoutReply("Configured timeout reply.");
  const canned = { text: timeoutReply, steps: [lookupStep(1)], finishReason: "timeout", timedOut: true, finalized: false };
  assert.equal(shouldVerifyTurn({ verificationConfig, responseText: timeoutReply, result: canned, timeoutReply }), false);
  // The configured reply text alone is enough to skip, whatever produced it.
  assert.equal(shouldVerifyTurn({ verificationConfig, responseText: "Configured timeout reply.", result: { steps: [] }, timeoutReply }), false);
  const finalized = { ...canned, text: "Two hits found.", finalized: true };
  assert.equal(shouldVerifyTurn({ verificationConfig, responseText: "Two hits found.", result: finalized, timeoutReply }), false);
  assert.equal(shouldVerifyTurn({ verificationConfig, responseText: "Normal reply.", result: { steps: [] }, timeoutReply }), true);
  assert.equal(shouldVerifyTurn({ verificationConfig: { enabled: false, mode: "off" }, responseText: "Normal reply.", result: { steps: [] }, timeoutReply }), false);
  assert.equal(shouldVerifyTurn({ verificationConfig, responseText: "", result: { steps: [] }, timeoutReply }), false);
});

test("finalization timeout has a bounded default", () => {
  assert.equal(resolveFinalizeTimeoutMs({}), DEFAULT_FINALIZE_TIMEOUT_MS);
  assert.equal(resolveFinalizeTimeoutMs({ loop: { turn_timeout_finalize_ms: 45000 } }), 45000);
  assert.equal(resolveFinalizeTimeoutMs({ loop: { turn_timeout_finalize_ms: 10 } }), 5000);
  assert.equal(resolveFinalizeTimeoutMs({ loop: { turn_timeout_finalize_ms: 10_000_000 } }), MAX_FINALIZE_TIMEOUT_MS);
  assert.equal(resolveFinalizeTimeoutMs({ loop: { turn_timeout_finalize_ms: "nope" } }), DEFAULT_FINALIZE_TIMEOUT_MS);
});

test("turn budget check flags step caps that cannot fit the turn timeout", () => {
  const deployment = {
    acl: {
      defaults: { tools: { enabled: false }, loop: { max_tool_steps: 0 } },
      permission_levels: {
        admin: { tools: { enabled: true }, loop: { max_tool_steps: 25 } },
        chat: { loop: { max_tool_steps: 15 } },
      },
      profiles: {
        guest: { tools: { enabled: true }, loop: { max_tool_steps: 8 } },
        patient: { tools: { enabled: true }, loop: { max_tool_steps: 25, turn_timeout_ms: 300000 } },
      },
    },
  };
  const overruns = findTurnBudgetOverruns(deployment);
  // chat has tools off; guest fits; patient has a longer timeout.
  assert.deepEqual(overruns.map((entry) => entry.profile), ["admin"]);
  assert.equal(overruns[0].timeoutMs, 120000);

  const lines = [];
  warnOnTurnBudgets(deployment, { warn: (line) => lines.push(line) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /max_tool_steps=25 .*turn_timeout_ms=120000.*: admin$/);

  const fixed = { acl: { ...deployment.acl, defaults: { ...deployment.acl.defaults, loop: { max_tool_steps: 0, turn_timeout_ms: 300000 } } } };
  assert.deepEqual(findTurnBudgetOverruns(fixed), []);
});
