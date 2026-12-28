import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type * as LiveLineModule from "../lib/sessions/live-line";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const { pickLiveLine }: typeof LiveLineModule = await import("../lib/sessions/live-line" + ".ts");

test("the working line comes from whichever source changed last, else the other, else null", () => {
  assert.equal(pickLiveLine("preview", "Thinking · 44s", "Thinking · 42s"), "Thinking · 44s");
  // A stalled inbox stream: the fetched pane moved last, so it wins over the frozen row.
  assert.equal(pickLiveLine("pane", "Thinking · 30s", "Thinking · 42s"), "Thinking · 42s");
  assert.equal(pickLiveLine("pane", "Thinking · 30s", null), "Thinking · 30s");
  assert.equal(pickLiveLine("preview", null, "Thinking · 42s"), "Thinking · 42s");
  assert.equal(pickLiveLine("preview", null, null), null);
  assert.equal(pickLiveLine("pane", "", ""), null);
});
