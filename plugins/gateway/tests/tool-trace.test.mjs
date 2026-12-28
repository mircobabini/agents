import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAssistantTurnMetadata,
  buildToolTrace,
  capToolTraceEvents,
  mergeToolTraces,
  resolveToolTraceConfig,
  sanitizeForTrace,
} from "../src/history/tool-trace.js";

test("resolveToolTraceConfig defaults to enabled when history is on", () => {
  const cfg = resolveToolTraceConfig({ enabled: true });
  assert.equal(cfg.enabled, true);
  assert.ok(cfg.max_events > 0);
});

test("resolveToolTraceConfig respects store_tool_trace false", () => {
  const cfg = resolveToolTraceConfig({ enabled: true, store_tool_trace: false });
  assert.equal(cfg.enabled, false);
});

test("sanitizeForTrace redacts secret-like keys on objects", () => {
  const out = sanitizeForTrace(
    { api_key: "sk-live-xxx", query: "hello", nested: { password: "x", ok: 1 } },
    2000,
  );
  assert.match(out, /\[redacted\]/);
  assert.match(out, /hello/);
  assert.doesNotMatch(out, /sk-live/);
});

test("sanitizeForTrace redacts secret-shaped plain strings", () => {
  const out = sanitizeForTrace("export TOKEN=ghp_abcdefghijklmnopqrstuv && Bearer abcdefghijklmnop", 2000);
  assert.match(out, /\[redacted\]/);
  assert.doesNotMatch(out, /ghp_abcdefgh/);
  assert.doesNotMatch(out, /Bearer abcdef/);
});

test("buildToolTrace extracts ordered call/result events", () => {
  const result = {
    steps: [
      {
        toolCalls: [{ toolName: "web_fetch", toolCallId: "c1", input: { url: "https://example.com" } }],
        toolResults: [{ toolName: "web_fetch", toolCallId: "c1", output: "page body" }],
      },
      {
        toolCalls: [{ toolName: "run_command", toolCallId: "c2", args: { cmd: "ls" } }],
        toolResults: [{ toolName: "run_command", toolCallId: "c2", output: "file.txt\n", isError: false }],
      },
    ],
  };
  const trace = buildToolTrace(result, resolveToolTraceConfig({ store_tool_trace: true }));
  assert.ok(Array.isArray(trace));
  assert.equal(trace.length, 4);
  assert.equal(trace[0].phase, "call");
  assert.equal(trace[0].name, "web_fetch");
  assert.equal(trace[1].phase, "result");
  assert.equal(trace[2].name, "run_command");
  assert.equal(trace[3].step, 1);
});

test("buildToolTrace returns null when disabled or empty", () => {
  assert.equal(buildToolTrace({ steps: [] }, resolveToolTraceConfig({ store_tool_trace: true })), null);
  assert.equal(
    buildToolTrace(
      { steps: [{ toolCalls: [{ toolName: "x", input: {} }], toolResults: [] }] },
      resolveToolTraceConfig({ store_tool_trace: false }),
    ),
    null,
  );
});

test("uncapped tool traces preserve every event and complete payload", () => {
  const output = "fixture-result-" + "x".repeat(12_000);
  const steps = Array.from({ length: 30 }, (_, index) => ({
    toolCalls: [{ toolName: "fixture_search", toolCallId: `c${index}`, input: { query: `q${index}` } }],
    toolResults: [{ toolName: "fixture_search", toolCallId: `c${index}`, output }],
  }));
  const cfg = resolveToolTraceConfig({ store_tool_trace: true, tool_trace: { uncapped: true } });
  const trace = buildToolTrace({ steps }, cfg);
  assert.equal(cfg.uncapped, true);
  assert.equal(trace.length, 60);
  assert.equal(trace.at(-1).output, output);
  assert.equal(trace.filter((event) => event.phase === "call").length, 30);
  assert.equal(trace.filter((event) => event.phase === "result").length, 30);
});

test("capToolTraceEvents issues omit meta under extreme budget without hanging", () => {
  const big = "x".repeat(8000);
  const events = [];
  for (let i = 0; i < 5; i += 1) {
    events.push({ step: i, phase: "result", name: `t${i}`, output: big });
  }
  const cfg = { ...resolveToolTraceConfig({ store_tool_trace: true }), max_total_chars: 500, max_events: 48 };
  const start = Date.now();
  const capped = capToolTraceEvents(events, cfg);
  assert.ok(Date.now() - start < 500, "cap must finish quickly (no hang)");
  assert.ok(Array.isArray(capped));
  assert.ok(capped.length >= 1);
  // Under a 500-char budget, either omit meta or heavily truncated residual
  const json = JSON.stringify(capped);
  assert.ok(json.length <= 2000);
  if (capped[0].name === "tool_trace_omitted") {
    assert.equal(capped[0].phase, "meta");
    assert.equal(capped[0].reason, "exceeded_max_total_chars");
  }
});

test("mergeToolTraces re-applies caps after concat", () => {
  const cfg = { ...resolveToolTraceConfig({ store_tool_trace: true }), max_events: 3, max_total_chars: 100_000 };
  const a = [
    { step: 0, phase: "call", name: "a" },
    { step: 0, phase: "result", name: "a", output: "1" },
  ];
  const b = [
    { step: 0, phase: "call", name: "b" },
    { step: 0, phase: "result", name: "b", output: "2" },
  ];
  const merged = mergeToolTraces(a, b, cfg);
  assert.equal(merged.length, 3);
  assert.equal(merged[2].name, "b");
  assert.equal(merged[2].step, 1); // renumbered
});

test("buildAssistantTurnMetadata includes toolTrace only when present", () => {
  const bare = buildAssistantTurnMetadata({
    model: "m",
    toolsUsed: ["web_fetch"],
  });
  assert.equal(bare.toolsUsed[0], "web_fetch");
  assert.equal(bare.toolTrace, undefined);

  const rich = buildAssistantTurnMetadata(
    {
      model: "m",
      toolsUsed: ["web_fetch"],
      toolTrace: [{ phase: "call", name: "web_fetch", step: 0 }],
    },
    { watchedThread: true },
  );
  assert.equal(rich.watchedThread, true);
  assert.equal(rich.toolTrace.length, 1);
});
