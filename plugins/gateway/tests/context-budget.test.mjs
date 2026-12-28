import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  compactContextBlock,
  compactToolStepMessages,
  estimateTokens,
  estimateToolSchemaTokens,
  IMAGE_TOKEN_ESTIMATE,
  isContextLengthError,
  resolveContextBudget,
  selectHistoryWindow,
} from "../src/runtime/context-budget.js";

test("context budget uses a proactive 70 percent ceiling", () => {
  const budget = resolveContextBudget({ contextWindow: 200000 });
  assert.equal(budget.contextWindow, 200000);
  assert.equal(budget.reserveTokens, 16384);
  assert.equal(budget.inputBudgetTokens, Math.floor((200000 - 16384) * 0.7));
});

test("history compaction preserves root and recent turns", () => {
  const history = [
    { ts: "1", role: "user", content: "original intent" },
    ...Array.from({ length: 20 }, (_, index) => ({ ts: String(index + 2), role: index % 2 ? "assistant" : "user", content: "x".repeat(2000) })),
  ];
  const result = selectHistoryWindow(history, 3000);
  assert.equal(result.kept[0].content, "original intent");
  assert.equal(result.kept.at(-1).ts, "21");
  assert.ok(result.compacted.length > 0);
});

test("tool compaction keeps the newest tool pair exact", () => {
  const messages = [
    { role: "user", content: "request" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "old", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "old", toolName: "read", output: `https://example.com/ticket/2773 ${"x".repeat(30000)}` }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "new", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "new", toolName: "read", output: "exact newest result" }] },
  ];
  const compacted = compactToolStepMessages(messages, 1000);
  assert.match(compacted[2].content[0].output, /Older tool output compacted/);
  assert.match(compacted[2].content[0].output, /https:\/\/example.com\/ticket\/2773/);
  assert.equal(compacted[4].content[0].output, "exact newest result");
  assert.ok(compacted[2].content[0].output.length <= 4000);
  assert.ok(estimateTokens(compacted) < estimateTokens(messages));
});

test("tool compaction preserves provider-valid output for empty tool results", () => {
  const messages = [
    { role: "user", content: "request" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "empty", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "empty", toolName: "read", output: undefined }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "latest", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "latest", toolName: "read", output: `${"x".repeat(20000)}` }] },
  ];
  const compacted = compactToolStepMessages(messages, 1000);
  assert.equal(compacted[2].content[0].output, "(no output)");
  assert.equal(typeof compacted[4].content[0].output, "string");
  assert.ok(compacted[4].content[0].output.length <= 2000);
});

test("tool compaction stringifies unserializable outputs", () => {
  const circular = { ok: true };
  circular.self = circular;
  const messages = [
    { role: "user", content: "request" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "circular", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "circular", toolName: "read", output: circular }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "latest", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "latest", toolName: "read", output: `${"x".repeat(20000)}` }] },
  ];
  const compacted = compactToolStepMessages(messages, 1000);
  assert.equal(compacted[2].content[0].output, "[object Object]");
});

test("provider context errors are recoverable and auth errors are not", () => {
  assert.ok(isContextLengthError({ status: 400, message: "maximum context length is 204800 tokens" }));
  assert.ok(isContextLengthError({ message: "prompt is too long" }));
  assert.ok(!isContextLengthError({ status: 401, message: "invalid api key" }));
});

test("dynamic context compaction retains exact operational facts", () => {
  const source = `ticket #2773 failed at https://example.com/tickets/2773\n${"x".repeat(30000)}\nwrite token: approve-123`;
  const compacted = compactContextBlock(source, 4000);
  assert.ok(compacted.length < source.length);
  assert.match(compacted, /ticket #2773/);
  assert.match(compacted, /https:\/\/example.com\/tickets\/2773/);
  assert.match(compacted, /approve-123/);
});

test("compaction enabled flag: on by default, snake and camel case disable", () => {
  assert.equal(resolveContextBudget({}, {}).enabled, true);
  assert.equal(resolveContextBudget({}, { compaction_enabled: false }).enabled, false);
  assert.equal(resolveContextBudget({}, { compactionEnabled: false }).enabled, false);
  assert.equal(resolveContextBudget({}, { compaction_enabled: true }).enabled, true);
});

test("compaction model policy passes through, including the 'same' sentinel", () => {
  assert.equal(resolveContextBudget({}, {}).compactionModel, null);
  assert.equal(resolveContextBudget({}, { compaction_model: "same" }).compactionModel, "same");
  assert.equal(resolveContextBudget({ compactionModel: "cheap-base" }, {}).compactionModel, "cheap-base");
  assert.equal(resolveContextBudget({ compactionModel: "cheap-base" }, { compaction_model: "same" }).compactionModel, "same");
});

test("image buffers are estimated by vision cost, not base64 length", () => {
  // The reported failure: a ~340KB image in a DM pushed preflight to 140k
  // tokens against a 128k budget. Real vision cost is ~1-2k tokens.
  const bigImage = Buffer.alloc(340 * 1024);
  const bare = estimateTokens(bigImage);
  assert.ok(bare <= IMAGE_TOKEN_ESTIMATE, `expected <= ${IMAGE_TOKEN_ESTIMATE}, got ${bare}`);

  const message = {
    role: "user",
    content: [{ type: "text", text: "what is this?" }, { type: "image", image: bigImage, mediaType: "image/jpeg" }],
  };
  assert.ok(estimateTokens([message]) < 2000);

  // A small image still counts its actual size rather than the flat cap.
  assert.ok(estimateTokens(Buffer.alloc(600)) < 400);

  // Six images (the thread re-attach cap) stay well under a 128k budget.
  const sixImages = Array.from({ length: 6 }, () => ({ type: "image", image: bigImage, mediaType: "image/jpeg" }));
  assert.ok(estimateTokens(sixImages) < 12_000);
});

test("tool schema tokens are estimated from serialized JSON schema, not zod internals", () => {
  const tools = {
    magic_admin_link: {
      description: "Generate a single-use magic admin login link for a hosted customer site.",
      inputSchema: z.object({
        domain: z.string().min(1).describe("Customer site domain."),
        environment: z.enum(["live", "staging"]).optional().describe("Which environment."),
      }),
    },
  };
  const wireTokens = estimateToolSchemaTokens(tools);
  const rawWalk = estimateTokens(tools);
  // The reported failure: raw-walking 77 zod tools estimated 58,622 tokens
  // for a tool block whose serialized wire cost was ~14,900 — the phantom
  // overage stripped every tool from the request.
  assert.ok(wireTokens > 10, `expected a real estimate, got ${wireTokens}`);
  assert.ok(wireTokens < rawWalk / 2, `wire=${wireTokens} should be far below raw walk=${rawWalk}`);
  assert.equal(estimateToolSchemaTokens(undefined), 0);
  assert.equal(estimateToolSchemaTokens(null), 0);

  // Pre-serialized (jsonSchema wrapper) and schema-less tools still count.
  const preSerialized = {
    simple: { description: "No schema tool." },
    wrapped: { description: "Wrapped.", inputSchema: { jsonSchema: { type: "object", properties: { q: { type: "string" } } } } },
  };
  assert.ok(estimateToolSchemaTokens(preSerialized) > 5);
});

test("configured budget is a hygiene cap: lowers the line, never raises it", () => {
  // Cap below the window-derived line: cap wins for compaction triggering,
  // but the window-derived correctness line is still reported separately so
  // the tool strip can gate on it.
  const capped = resolveContextBudget({ contextWindow: 500000 }, { input_budget_tokens: 150000 });
  assert.equal(capped.inputBudgetTokens, 150000);
  assert.equal(capped.windowBudgetTokens, Math.floor((500000 - 16384) * 0.7));

  // Cap above the window-derived line: the 70% line still governs.
  const tooHigh = resolveContextBudget({ contextWindow: 128000 }, { input_budget_tokens: 150000 });
  assert.equal(tooHigh.inputBudgetTokens, Math.floor((128000 - 16384) * 0.7));

  // No cap: both lines coincide.
  const uncapped = resolveContextBudget({ contextWindow: 500000 });
  assert.equal(uncapped.inputBudgetTokens, uncapped.windowBudgetTokens);
});

test("tool compaction keeps AI SDK typed outputs typed", () => {
  const messages = [
    { role: "user", content: "request" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "json", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "json", toolName: "read", output: { type: "json", value: { body: "x".repeat(30000) } } }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "err", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "err", toolName: "read", output: { type: "error-text", value: "failed ".repeat(5000) } }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "small", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "small", toolName: "read", output: { type: "text", value: "short" } }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "latest", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "latest", toolName: "read", output: { type: "text", value: "y".repeat(20000) } }] },
  ];
  const compacted = compactToolStepMessages(messages, 1000);
  const outputs = compacted.filter((message) => message.role === "tool").map((message) => message.content[0].output);
  assert.equal(outputs[0].type, "text");
  assert.match(outputs[0].value, /Older tool output compacted/);
  assert.ok(outputs[0].value.length <= 4000);
  assert.equal(outputs[1].type, "error-text");
  assert.deepEqual(outputs[2], { type: "text", value: "short" });
  assert.equal(outputs[3].type, "text");
  assert.ok(outputs[3].value.length <= 2000);
  for (const output of outputs) assert.equal(typeof output.value, "string");
});

test("tool compaction turns oversized content outputs into text and drops media", () => {
  const image = { type: "image-data", data: "A".repeat(400000), mediaType: "image/png" };
  const messages = [
    { role: "user", content: "request" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "media", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "media", toolName: "read", output: {
      type: "content",
      value: [{ type: "text", text: `https://example.com/ticket/42 ${"z".repeat(30000)}` }, image],
    } }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "latest", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "latest", toolName: "read", output: { type: "text", value: "exact" } }] },
  ];
  const compacted = compactToolStepMessages(messages, 1000);
  const output = compacted[2].content[0].output;
  assert.equal(output.type, "text");
  assert.match(output.value, /https:\/\/example.com\/ticket\/42/);
  assert.match(output.value, /\[image-data image\/png omitted\]/);
  assert.deepEqual(compacted[4].content[0].output, { type: "text", value: "exact" });
});

test("base64 image parts are estimated by vision cost, not string length", () => {
  const base64 = "A".repeat(800000);
  const toolMessage = { role: "tool", content: [{ type: "tool-result", toolCallId: "t", toolName: "read", output: {
    type: "content",
    value: [{ type: "text", text: "caption" }, { type: "image-data", data: base64, mediaType: "image/jpeg" }],
  } }] };
  assert.ok(estimateTokens(toolMessage) <= IMAGE_TOKEN_ESTIMATE + 100);
  const userMessage = { role: "user", content: [{ type: "image", image: base64, mediaType: "image/png" }] };
  assert.ok(estimateTokens(userMessage) <= IMAGE_TOKEN_ESTIMATE + 100);
  const textFile = { type: "file-data", data: base64, mediaType: "text/plain" };
  assert.ok(estimateTokens(textFile) > 100000);
});

test("tool compaction drops media from content outputs even when the text is short", () => {
  const screenshot = () => ({ type: "image-data", data: "B".repeat(400000), mediaType: "image/png" });
  const messages = [
    { role: "user", content: "request" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "shots", toolName: "screenshot", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "shots", toolName: "screenshot", output: {
      type: "content",
      value: [{ type: "text", text: "three screenshots" }, screenshot(), screenshot(), screenshot()],
    } }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "latest", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "latest", toolName: "read", output: { type: "text", value: "exact" } }] },
  ];
  const before = estimateTokens(messages);
  const compacted = compactToolStepMessages(messages, 1000);
  const output = compacted[2].content[0].output;
  assert.equal(output.type, "text");
  assert.equal(output.value, "three screenshots\n[image-data image/png omitted]\n[image-data image/png omitted]\n[image-data image/png omitted]");
  assert.ok(estimateTokens(compacted) < before / 10);
});

test("tool compaction maps oversized error-json to error-text and leaves execution-denied alone", () => {
  const denied = { type: "execution-denied", reason: "not approved" };
  const messages = [
    { role: "user", content: "request" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "err", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "err", toolName: "read", output: { type: "error-json", value: { message: "failed ".repeat(5000) } } }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "deny", toolName: "write", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "deny", toolName: "write", output: denied }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "latest", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "latest", toolName: "read", output: { type: "text", value: "exact" } }] },
  ];
  const compacted = compactToolStepMessages(messages, 1000);
  const errorOutput = compacted[2].content[0].output;
  assert.equal(errorOutput.type, "error-text");
  assert.equal(typeof errorOutput.value, "string");
  assert.match(errorOutput.value, /Older tool output compacted/);
  assert.ok(errorOutput.value.length <= 4000);
  assert.deepEqual(compacted[4].content[0].output, denied);
});
