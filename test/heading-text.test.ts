import assert from "node:assert/strict";
import test from "node:test";
import { plainHeadingText, sanitizeFrontmatterValue } from "../lib/heading-text.ts";

test("plainHeadingText unwraps linkified headings and emphasis", () => {
  assert.equal(plainHeadingText("[IDENTITY.md](http://IDENTITY.md) - Who Am I?"), "IDENTITY.md - Who Am I?");
  assert.equal(plainHeadingText("**Botley** `daemon`"), "Botley daemon");
  assert.equal(plainHeadingText("Agent_007"), "Agent_007");
  assert.equal(plainHeadingText("_Botley_ 2*3"), "Botley 2*3");
});

test("sanitizeFrontmatterValue keeps values on one line", () => {
  assert.equal(sanitizeFrontmatterValue("Foo\nfeeds: enabled"), "Foo feeds: enabled");
  assert.equal(sanitizeFrontmatterValue("  Botley\t "), "Botley");
  assert.equal(sanitizeFrontmatterValue("x".repeat(200)).length, 120);
  assert.equal(sanitizeFrontmatterValue("x".repeat(600), 500).length, 500);
});
