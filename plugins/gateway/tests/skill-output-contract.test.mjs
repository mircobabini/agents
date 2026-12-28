import { test } from "node:test";
import assert from "node:assert/strict";
import { outputMatchesContract } from "../src/runtime/skills/runner.js";

test("no output_must_match frontmatter passes anything", () => {
  assert.equal(outputMatchesContract("Still waiting.", {}), true);
  assert.equal(outputMatchesContract("", {}), true);
});

test("matching output passes", () => {
  const fm = { output_must_match: "\\*\\*PR:" };
  assert.equal(outputMatchesContract("---\n**PR: repo#1 — Title**\nbody", fm), true);
});

test("non-matching output fails", () => {
  const fm = { output_must_match: "\\*\\*PR:" };
  assert.equal(outputMatchesContract("Still waiting. I'll check again in a moment.", fm), false);
  assert.equal(outputMatchesContract("", fm), false);
});

test("invalid regex is ignored rather than blocking output", () => {
  assert.equal(outputMatchesContract("anything", { output_must_match: "([" }), true);
});
