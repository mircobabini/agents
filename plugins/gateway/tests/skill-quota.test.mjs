import { test } from "node:test";
import assert from "node:assert/strict";
import { detectQuotaFailure } from "../src/runtime/skills/runner.js";

test("detectQuotaFailure recognizes a metered API cap and its reset date", () => {
  const q = detectQuotaFailure(
    "API Error: 400 You have reached your specified API usage limits. "
    + "You will regain access on 2026-09-01 at 00:00 UTC.",
  );
  assert.ok(q);
  assert.equal(new Date(q.resetAt).toISOString(), "2026-09-01T00:00:00.000Z");
  assert.match(q.message, /^API Error: 400 You have reached/);
});

test("detectQuotaFailure recognizes a claude.ai rate-limit window", () => {
  const q = detectQuotaFailure("Claude usage limit reached. Your limit will reset at 2026-08-20 18:00 UTC.");
  assert.ok(q);
  assert.equal(new Date(q.resetAt).toISOString(), "2026-08-20T18:00:00.000Z");
});

test("detectQuotaFailure reports a quota hit even with no parseable reset", () => {
  const q = detectQuotaFailure("API Error: 400 Credit balance is too low");
  assert.ok(q);
  assert.equal(q.resetAt, null);
});

test("detectQuotaFailure leaves unrelated failures to the generic path", () => {
  assert.equal(detectQuotaFailure("API Error: 529 overloaded_error"), null);
  assert.equal(detectQuotaFailure("Error: ENOENT no such file or directory"), null);
  assert.equal(detectQuotaFailure(""), null);
  assert.equal(detectQuotaFailure(null), null);
});
