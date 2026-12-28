import assert from "node:assert/strict";
import test from "node:test";
import { applyDepth, resolveDepth } from "../plugins/feeds/lib/depth.ts";

test("read on a long body promotes to deep and does not slice", () => {
  const body = "x".repeat(26031);
  const out = applyDepth(body, "read");
  assert.equal(out.depth, "deep");
  assert.equal(out.depthRequested, "read");
  assert.equal(out.truncated, false);
  assert.equal(out.body, body);
  assert.equal(resolveDepth(body, "read"), "deep");
});

test("read on a short body stays read", () => {
  const body = "short article";
  const out = applyDepth(body, "read");
  assert.equal(out.depth, "read");
  assert.equal(out.truncated, false);
  assert.equal(out.body, body);
});

test("skim still slices and says how much is missing", () => {
  const body = "y".repeat(80866);
  const out = applyDepth(body, "skim");
  assert.equal(out.depth, "skim");
  assert.equal(out.truncated, true);
  assert.match(out.body, /\[TRUNCATED: showing first 800 and last 400 of 80,866 characters \(~1%\)/);
  assert.match(out.body, /You have NOT seen the rest/);
  assert.ok(out.body.startsWith("y".repeat(800)));
  assert.ok(out.body.endsWith("y".repeat(400)));
});

test("deep never truncates", () => {
  const body = "z".repeat(219742);
  const out = applyDepth(body, "deep");
  assert.equal(out.depth, "deep");
  assert.equal(out.truncated, false);
  assert.equal(out.body.length, 219742);
});
