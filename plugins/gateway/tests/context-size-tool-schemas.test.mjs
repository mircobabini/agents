import { test } from "node:test";
import assert from "node:assert/strict";
import { tool } from "ai";
import { z } from "zod";
import { buildContextSizeSnapshot } from "../src/runtime/turn-handler.js";
import { estimateTokens, estimateToolSchemaTokens } from "../src/runtime/context-budget.js";

// A tool carrying a real zod schema: the live object holds far more string
// material in the schema's internals than the JSON Schema the model receives.
const tools = {
  lookup_record: tool({
    description: "Look up a record in the example system by identifier.",
    inputSchema: z.object({
      record_id: z.string().min(1).describe("Identifier of the record to fetch."),
      include_history: z.boolean().optional().describe("Include the change history."),
      fields: z.array(z.string()).optional().describe("Restrict the response to these fields."),
    }),
    execute: async () => ({ ok: true }),
  }),
  create_record: tool({
    description: "Create a record in the example system.",
    inputSchema: z.object({
      title: z.string().min(1).describe("Short title for the record."),
      body: z.string().optional().describe("Long-form body text."),
      priority: z.enum(["low", "normal", "high"]).optional().describe("Relative priority."),
    }),
    execute: async () => ({ ok: true }),
  }),
};

const snapshot = () => buildContextSizeSnapshot({
  context: { platform: "test", workspace: "acme", channel: "C_TEST_001" },
  modelId: "test-model",
  contextBudget: { contextWindow: 200000, inputBudgetTokens: 128000 },
  messages: [{ role: "user", content: "hello" }],
  tools,
});

test("tool_schemas reports the serialized schema cost, not the live object", () => {
  const reported = snapshot().sources.tool_schemas.estimatedTokens;
  assert.equal(reported, estimateToolSchemaTokens(tools));
});

test("tool_schemas counts every tool", () => {
  assert.equal(snapshot().sources.tool_schemas.count, Object.keys(tools).length);
});

test("the turn total is built on the schema cost", () => {
  const snap = snapshot();
  const messageTokens = estimateTokens([{ role: "user", content: "hello" }]);
  assert.equal(snap.estimatedTokens, messageTokens + snap.sources.tool_schemas.estimatedTokens);
});

test("no tools means no schema cost", () => {
  const snap = buildContextSizeSnapshot({ messages: [], tools: null });
  assert.equal(snap.sources.tool_schemas.estimatedTokens, 0);
  assert.equal(snap.sources.tool_schemas.count, 0);
});
