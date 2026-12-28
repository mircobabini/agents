import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeEmoji, _emojiSets } from "../src/runtime/skills/reactions.js";

test("plain reactions pass through unchanged", () => {
  assert.equal(normalizeEmoji("+1"), "+1");
  assert.equal(normalizeEmoji("thumbsup"), "thumbsup");
  assert.equal(normalizeEmoji("x"), "x");
});

test("skin-tone modifiers are stripped", () => {
  // Exact shape from Chris's reaction, AcmeLMS Slack 2026-08-12.
  assert.equal(normalizeEmoji("+1::skin-tone-3"), "+1");
  assert.equal(normalizeEmoji("thumbsdown::skin-tone-5"), "thumbsdown");
});

test("normalized skin-toned accept/cancel reactions match the emoji sets", () => {
  assert.ok(_emojiSets.ACCEPT.has(normalizeEmoji("+1::skin-tone-3")));
  assert.ok(_emojiSets.CANCEL.has(normalizeEmoji("-1::skin-tone-2")));
});

test("empty and null input normalize to empty string", () => {
  assert.equal(normalizeEmoji(""), "");
  assert.equal(normalizeEmoji(null), "");
  assert.equal(normalizeEmoji(undefined), "");
});
