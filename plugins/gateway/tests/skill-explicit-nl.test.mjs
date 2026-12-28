import { test } from "node:test";
import assert from "node:assert/strict";
import { passesCheapGate } from "../src/runtime/skills/intent.js";
import { resolveModel } from "../src/runtime/skills/workers/local-claude.js";

test("explicit skills are filtered out of the NL candidate set", () => {
  const all = [
    { name: "digest-sip", explicit: true, gate_patterns: ["\\bsip the feed\\b"] },
    { name: "pr-review", explicit: false, gate_patterns: ["(?=.*\\breview)(?=.*github\\.com)"] },
  ];
  const nl = all.filter((s) => !s.explicit);
  assert.equal(nl.length, 1);
  assert.equal(nl[0].name, "pr-review");
  // Cheap gate must not fire on an explicit-only skill's patterns once filtered.
  assert.equal(passesCheapGate("please sip the feed now", nl), false);
  assert.equal(passesCheapGate("please sip the feed now", all), true);
});

test("resolveModel remaps dead kimi / opencode ids to sonnet", () => {
  assert.equal(resolveModel("sonnet"), "claude-sonnet-5-5");
  assert.equal(resolveModel("kimi-k2.5"), "claude-sonnet-5-5");
  assert.equal(resolveModel("kimi-k2.5-free"), "claude-sonnet-5-5");
  assert.equal(resolveModel("moonshotai/kimi-k2.7-code"), "claude-sonnet-5-5");
  assert.equal(resolveModel("opencode/kimi-k2.5"), "claude-sonnet-5-5");
  assert.equal(resolveModel("claude-opus-4-8"), "claude-opus-4-8");
});

test("tier aliases point at the current model generation", () => {
  assert.equal(resolveModel("opus"), "claude-opus-5-5");
  assert.equal(resolveModel("sonnet"), "claude-sonnet-5-5");
  assert.equal(resolveModel(undefined), "claude-sonnet-5-5");
});
