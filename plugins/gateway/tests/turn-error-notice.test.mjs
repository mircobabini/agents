import test from "node:test";
import assert from "node:assert/strict";
import { classifyErrorMessage, errorDetailLine } from "../src/runtime/thread-utils.js";

test("classifyErrorMessage flags out-of-credit / quota errors", () => {
  assert.match(classifyErrorMessage({ status: 402, message: "Payment required" }), /out of credits/i);
  assert.match(classifyErrorMessage({ message: "You exceeded your current quota, please check your plan and billing details." }), /out of credits/i);
  assert.match(classifyErrorMessage({ message: "Insufficient credits on account" }), /out of credits/i);
});

test("classifyErrorMessage does not misfire on unrelated billing errors", () => {
  assert.doesNotMatch(classifyErrorMessage({ message: "Failed to update billing address" }), /out of credits/i);
  assert.doesNotMatch(classifyErrorMessage({ message: "billing webhook signature mismatch" }), /out of credits/i);
  assert.match(classifyErrorMessage({ message: "Billing hard limit exceeded" }), /out of credits/i);
});

test("errorDetailLine neutralizes mentions and bearer tokens", () => {
  const d = errorDetailLine({ message: "notify @everyone <@12345> Bearer abcdef123456789012 failed" });
  assert.ok(!d.includes("@everyone"));
  assert.ok(!d.includes("<@12345>"));
  assert.ok(!d.includes("abcdef123456789012"));
});

test("classifyErrorMessage keeps existing branches", () => {
  assert.match(classifyErrorMessage({ status: 429 }), /rate limit/i);
  assert.match(classifyErrorMessage({ status: 503 }), /server error/i);
});

test("errorDetailLine trims, collapses, and masks key-like tokens", () => {
  assert.equal(errorDetailLine({ message: "  a\n  b  " }), "a b");
  assert.equal(errorDetailLine(null), "");
  const masked = errorDetailLine({ message: "auth failed for sk-abc123DEF456ghi789 token" });
  assert.ok(!masked.includes("sk-abc123DEF456ghi789"));
  assert.ok(masked.includes("[key]"));
  const long = errorDetailLine({ message: "x".repeat(300) });
  assert.ok(long.length <= 201);
});
