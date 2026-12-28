import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./fixtures/tsx-loader.mjs", import.meta.url);
const { formatBuildId, isDifferentBuild } = await import("../lib/app-version");

test("formatBuildId formats sha and timestamp while ignoring empty or unknown sha", () => {
  assert.equal(formatBuildId("abc1234", "2026-12-11T14:00:00.000Z"), "abc1234:2026-12-11T14:00:00.000Z");
  assert.equal(formatBuildId("abc1234", null), "abc1234");
  assert.equal(formatBuildId("unknown", "2026-12-11T14:00:00.000Z"), "2026-12-11T14:00:00.000Z");
  assert.equal(formatBuildId(null, "2026-12-11T14:00:00.000Z"), "2026-12-11T14:00:00.000Z");
  assert.equal(formatBuildId("unknown", ""), null);
  assert.equal(formatBuildId(null, null), null);
});

test("isDifferentBuild flags mismatches only when both build IDs are known", () => {
  assert.equal(isDifferentBuild("abc:t1", "abc:t1"), false);
  assert.equal(isDifferentBuild("abc:t1", "def:t2"), true);
  assert.equal(isDifferentBuild("abc:t1", "abc:t2"), true);
  assert.equal(isDifferentBuild(null, "def:t2"), false);
  assert.equal(isDifferentBuild("abc:t1", null), false);
  assert.equal(isDifferentBuild(null, null), false);
});
