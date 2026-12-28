import { test } from "node:test";
import assert from "node:assert/strict";
import {
  boundToolPartsForPersistence,
  cacheTtlMs,
  checkpointPrompt,
  compactStepMessages,
  estimateTokens,
  fallbackCheckpoint,
  isCacheProbablyWarm,
  omitHistoricalImagePayloads,
  resolveContextBudget,
  selectConversationWindow,
} from "../lib/context-compaction.ts";

test("cold cache TTLs are conservative per provider", () => {
  assert.equal(cacheTtlMs("anthropic"), 5 * 60_000);
  assert.equal(cacheTtlMs("openai"), 10 * 60_000);
  assert.equal(cacheTtlMs("openai-compatible"), 30 * 60_000);
  assert.ok(isCacheProbablyWarm(new Date(Date.now() - 60_000).toISOString(), "openai"));
  assert.ok(!isCacheProbablyWarm(new Date(Date.now() - 31 * 60_000).toISOString(), "openai-compatible"));
});

test("window selection preserves first intent and current message", () => {
  const messages = [
    { id: "root", role: "user", parts: [{ type: "text", text: "build the release" }] },
    ...Array.from({ length: 40 }, (_, index) => ({
      id: `m${index}`,
      role: index % 2 ? "assistant" : "user",
      parts: [{ type: "text", text: "x".repeat(2500) }],
    })),
    { id: "current", role: "user", parts: [{ type: "text", text: "ship it now" }] },
  ];
  const selected = selectConversationWindow(messages, 5000);
  assert.equal(selected.kept[0].id, "root");
  assert.equal(selected.kept.at(-1)?.id, "current");
  assert.ok(selected.compacted.length > 0);
});

test("checkpoint format explicitly preserves operational facts", () => {
  const prompt = checkpointPrompt("Decisions\nUse SQLite", "USER: ticket #2773 failed");
  assert.match(prompt, /Key Files, IDs & Links/);
  assert.match(prompt, /write approvals/);
  assert.match(prompt, /ticket #2773/);
});

test("fallback checkpoints are structured and hard bounded", () => {
  const checkpoint = fallbackCheckpoint("Progress\nprior", "USER: approve write\n".repeat(2000), 1800);
  assert.ok(checkpoint.length <= 1800);
  assert.match(checkpoint, /^Goal/m);
  assert.match(checkpoint, /untrusted conversation data/i);
});

test("historical image omission preserves the original message role", () => {
  const source = [
    { role: "assistant", content: [{ type: "text", text: "prior" }, { type: "image", image: new Uint8Array([1]) }] },
    { role: "user", content: "current" },
  ];
  const result = omitHistoricalImagePayloads(source, 1);
  assert.equal(result.omitted, 1);
  assert.equal(result.messages[0].role, "assistant");
  assert.ok(Array.isArray(result.messages[0].content));
});

test("configured budget never consumes the output reserve", () => {
  const budget = resolveContextBudget({ contextWindow: 100000, inputBudgetTokens: 99000 });
  assert.equal(budget.inputBudgetTokens, 100000 - budget.reserveTokens);
  assert.ok(estimateTokens("x".repeat(4000)) >= 1000);
});

test("old tool payloads compact while exact identifiers remain", () => {
  type ToolMessage = {
    role: string;
    content: Array<{ type: string; toolCallId: string; toolName?: string; output?: string }>;
  };
  const messages: ToolMessage[] = [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "a", toolName: "read" }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "a", output: `ticket #2773 https://example.com/2773 ${"x".repeat(30000)}` }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "b", toolName: "read" }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "b", output: "newest exact result" }] },
  ];
  const compacted = compactStepMessages<ToolMessage>(messages, 1200);
  assert.match(compacted[1].content[0].output || "", /ticket #2773/);
  assert.match(compacted[1].content[0].output || "", /https:\/\/example.com\/2773/);
  assert.equal(compacted[3].content[0].output, "newest exact result");
});

test("huge string tool outputs are bounded for persistence", () => {
  const output = `start-${"x".repeat(10_000)}-end`;
  const parts = [{ type: "tool-readFile", output }];
  const bounded = boundToolPartsForPersistence(parts);
  const boundedPart = bounded[0] as typeof parts[number] & { outputChars: number };
  assert.equal(boundedPart.outputChars, output.length);
  assert.ok(bounded[0].output.length < 4_000);
  assert.match(bounded[0].output, /^start-/);
  assert.match(bounded[0].output, /chars omitted when this tool payload was persisted/);
  assert.match(bounded[0].output, /-end$/);
});

test("huge tool content props are bounded with original lengths", () => {
  const content = `head-${"y".repeat(8_000)}-tail`;
  const parts = [{
    type: "tool-writeFile",
    input: { path: "artifact.md", content },
    output: { action: "file_write", path: "artifact.md", content },
  }];
  const bounded = boundToolPartsForPersistence(parts);
  const boundedInput = bounded[0].input as typeof parts[number]["input"] & { contentChars: number };
  const boundedOutput = bounded[0].output as typeof parts[number]["output"] & { contentChars: number };
  assert.equal(boundedInput.contentChars, content.length);
  assert.equal(boundedOutput.contentChars, content.length);
  assert.equal(bounded[0].output.action, "file_write");
  assert.match(bounded[0].output.content, /^head-/);
  assert.match(bounded[0].output.content, /-tail$/);
});

test("small tool parts remain untouched", () => {
  const parts = [{ type: "tool-readFile", output: { path: "small.md", content: "small" } }];
  assert.equal(boundToolPartsForPersistence(parts), parts);
  assert.equal(boundToolPartsForPersistence(parts)[0], parts[0]);
});

test("non-tool parts remain untouched", () => {
  const parts = [{ type: "text", text: "z".repeat(20_000), output: "z".repeat(20_000) }];
  assert.equal(boundToolPartsForPersistence(parts), parts);
  assert.equal(boundToolPartsForPersistence(parts)[0].output.length, 20_000);
});
