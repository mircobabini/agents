import assert from "node:assert/strict";
import test from "node:test";
import { boundedSerialize } from "../lib/bounded-serialize.ts";

test("boundedSerialize caps huge strings without emitting the full payload", () => {
  const preview = boundedSerialize({ content: "x".repeat(160 * 1024) });
  assert.ok(preview.startsWith("~160 KB payload — bounded preview:"));
  assert.ok(preview.includes("chars truncated"));
  assert.ok(preview.length <= 8000);
});

test("boundedSerialize stops walking objects at the entry limit", () => {
  let reads = 0;
  const payload: Record<string, unknown> = {};
  for (let index = 0; index < 100; index++) {
    Object.defineProperty(payload, `field${index}`, {
      enumerable: true,
      get() {
        reads++;
        return index;
      },
    });
  }
  const preview = boundedSerialize(payload);
  assert.equal(reads, 50);
  assert.match(preview, /entries truncated/);
});
