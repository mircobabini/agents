import { test } from "node:test";
import assert from "node:assert/strict";
import { tool } from "ai";
import { z } from "zod";
import { buildContextSizeSnapshot, summarizeContextSources } from "../src/runtime/turn-handler.js";

const tools = {
  lookup_record: tool({
    description: "Look up a record in the example system by identifier.",
    inputSchema: z.object({ record_id: z.string().describe("Identifier of the record.") }),
    execute: async () => ({ ok: true }),
  }),
};

test("summarizeContextSources keeps one token estimate per source plus the tool count", () => {
  const snapshot = buildContextSizeSnapshot({
    context: { platform: "test", workspace: "acme", channelId: "C_TEST_001" },
    modelId: "test-model",
    contextBudget: { contextWindow: 200000, inputBudgetTokens: 128000 },
    systemParts: { stable: "stable system prompt ".repeat(40), dynamic: "## Topic Context: Acme\nrules ".repeat(10) },
    history: [{ role: "user", content: "earlier question about an acme ticket" }],
    text: "and now?",
    messages: [{ role: "user", content: "hello" }],
    tools,
  });
  const summary = summarizeContextSources(snapshot);

  assert.deepEqual(Object.keys(summary).sort(), [
    "checkpoint", "current_turn", "history", "system_dynamic", "system_stable", "toolCount", "tool_schemas",
  ]);
  assert.equal(summary.toolCount, 1);
  assert.equal(summary.system_stable, snapshot.sources.system_stable.estimatedTokens);
  assert.equal(summary.system_dynamic, snapshot.sources.system_dynamic.estimatedTokens);
  assert.equal(summary.tool_schemas, snapshot.sources.tool_schemas.estimatedTokens);
  assert.ok(summary.system_stable > 0 && summary.system_dynamic > 0 && summary.tool_schemas > 0);
  for (const value of Object.values(summary)) assert.equal(typeof value, "number");
});

test("summarizeContextSources tolerates a missing snapshot", () => {
  assert.deepEqual(summarizeContextSources(undefined), { toolCount: 0 });
  assert.deepEqual(summarizeContextSources({ sources: null }), { toolCount: 0 });
});
