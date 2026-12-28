import test from "node:test";
import assert from "node:assert/strict";
import { toolResultFailed } from "../src/history/tool-result-status.js";
import { buildToolTrace } from "../src/history/tool-trace.js";
import { FAILED_RESULT_LABEL, summarizeToolResults } from "../src/runtime/turn-handler.js";

test("a result that reports its own failure counts as failed, whatever shape it takes", () => {
  const failed = [
    { toolName: "read_file", isError: true, output: "boom" },
    { toolName: "read_file", error: new Error("boom") },
    { toolName: "read_file", output: { type: "error-text", value: "boom" } },
    { toolName: "plugin_read", output: { ok: false, error: "No such file: notes.md" } },
    { toolName: "plugin_write", output: { success: false } },
    { toolName: "plugin_read", output: '{"ok":false,"error":"No such file: notes.md"}' },
    { toolName: "read_attachment", output: "Error reading attachment: download failed with HTTP 404" },
    { toolName: "analyze_image", output: "Image analysis failed via test/vision-model: model not available" },
    { toolName: "legacy_tool", result: "error: timeout" },
    { toolName: "summarize_chat", output: "Failed to generate summary: model not available" },
    { toolName: "web_fetch", output: "Error fetching URL: HTTP 500" },
    { toolName: "plugin_read", output: '{"error":"No such file: notes.md","ok":false}' },
    { toolName: "plugin_read", output: `{"ok":false,"error":"${"x".repeat(70000)}` },
  ];
  for (const result of failed) assert.equal(toolResultFailed(result), true, JSON.stringify(result));
});

test("a successful result is not failed because it talks about errors", () => {
  const fine = [
    { toolName: "read_file", output: "file.txt\n", isError: false },
    { toolName: "plugin_read", output: { ok: true, content: "The deploy failed twice last week." } },
    { toolName: "plugin_list", output: { results: [], errors: [] } },
    { toolName: "web_fetch", output: `# Status codes\n\n${"Paragraph. ".repeat(40)}\nError 404 means the page is missing; the job failed.` },
    { toolName: "search", output: "3 matches for \"failed login\" in project-alpha." },
    { toolName: "plugin_read", output: '{"ok":true,"note":"ok: false is what a failure looks like"}' },
    { toolName: "read_file", output: "Error handling in JavaScript\n\nThis guide covers try and catch." },
    { toolName: "web_fetch", output: "Build failed on main after the last merge. The team is looking into it." },
    { toolName: "read_file", output: "Errors and failed logins are listed below.\n- none" },
    { toolName: "plugin_read", output: '{"error":null,"ok":true}' },
    { toolName: "noop", output: null },
    null,
  ];
  for (const result of fine) assert.equal(toolResultFailed(result), false, JSON.stringify(result));
});

test("the stored tool trace marks a self-reported failure as an error", () => {
  const trace = buildToolTrace({
    steps: [{
      toolCalls: [
        { toolName: "analyze_image", toolCallId: "c1", input: { image: "1" } },
        { toolName: "plugin_read", toolCallId: "c2", input: { path: "notes.md" } },
        { toolName: "read_file", toolCallId: "c3", input: { path: "file.txt" } },
      ],
      toolResults: [
        { toolName: "analyze_image", toolCallId: "c1", output: "Image analysis failed via test/vision-model: model not available" },
        { toolName: "plugin_read", toolCallId: "c2", output: { ok: false, error: "No such file: notes.md" } },
        { toolName: "read_file", toolCallId: "c3", output: "hello\n" },
      ],
    }],
  });
  const results = Object.fromEntries(trace.filter((event) => event.phase === "result").map((event) => [event.toolCallId, event.isError]));
  assert.deepEqual(results, { c1: true, c2: true, c3: false });
});

test("verifier evidence labels the failed calls and leaves the others untouched", () => {
  const summary = summarizeToolResults({
    steps: [{
      toolResults: [
        { toolName: "analyze_image", output: "Image analysis failed via test/vision-model: model not available" },
        { toolName: "read_attachment", output: "Error reading attachment: download failed with HTTP 404" },
        { toolName: "store_note", output: { ok: true, stored: "project-alpha kickoff is on Tuesday" } },
      ],
    }],
  }, 2000, 20000);
  assert.ok(summary.includes(`analyze_image ${FAILED_RESULT_LABEL}: Image analysis failed`));
  assert.ok(summary.includes(`read_attachment ${FAILED_RESULT_LABEL}: Error reading attachment`));
  assert.ok(summary.includes('store_note: {"ok":true'));
  assert.equal(summary.split(FAILED_RESULT_LABEL).length - 1, 2);
});

test("a failed call omitted for length is still named as failed", () => {
  const big = "x".repeat(5000);
  const summary = summarizeToolResults({
    steps: [{
      toolResults: [
        { toolName: "search", output: big },
        { toolName: "plugin_read", output: { ok: false, error: `No such file. ${big}` } },
        { toolName: "search", output: big },
        { toolName: "search", output: big },
      ],
    }],
  }, 5000, 12000);
  assert.match(summary, /Evidence note/);
  assert.ok(summary.includes(`plugin_read ${FAILED_RESULT_LABEL}`));
});
