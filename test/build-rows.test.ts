import assert from "node:assert/strict";
import test from "node:test";
import { buildActivityRows, toolOutputDetail } from "../lib/stream/build-rows.ts";

test("tool output detail reads only known scalar fields", () => {
  const output = {
    path: "/tmp/result.txt",
    content: "x".repeat(500_000),
  };
  assert.equal(toolOutputDetail(output), "path: /tmp/result.txt");
});

test("tool output detail slices huge strings directly", () => {
  assert.equal(toolOutputDetail("x".repeat(500_000)), "x".repeat(120));
});

test("activity rows bound tool error text", () => {
  const { rows } = buildActivityRows({
    parts: [{
      type: "tool-readFile",
      toolCallId: "call-1",
      state: "output-error",
      errorText: "failure ".repeat(1000),
    }],
  });
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].errorText?.length, 2000);
});
