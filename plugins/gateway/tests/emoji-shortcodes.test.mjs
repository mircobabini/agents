import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeEmojiShortcodes, resolveEmojiShortcodeConfig } from "../src/runtime/emoji-shortcodes.js";

const deployment = (emoji_shortcodes) => ({ response: { emoji_shortcodes } });
const withFallback = deployment({ allowed: ["white_check_mark", "warning"], fallback: "white_check_mark" });
const noFallback = deployment({ allowed: ["white_check_mark", "warning"] });

test("no config leaves the reply untouched", () => {
  const text = "Done :tada: 🎉";
  assert.equal(normalizeEmojiShortcodes(text, {}), text);
  assert.equal(normalizeEmojiShortcodes(text, deployment({ allowed: [] })), text);
  assert.equal(normalizeEmojiShortcodes(text, deployment({ allowed: ["", "  "] })), text);
  assert.equal(resolveEmojiShortcodeConfig(undefined), null);
});

test("allowed shortcodes survive, others become the fallback", () => {
  assert.equal(
    normalizeEmojiShortcodes("Deployed :white_check_mark: :tada: careful :warning:", withFallback),
    "Deployed :white_check_mark: :white_check_mark: careful :warning:",
  );
});

test("disallowed shortcodes are removed when no usable fallback is set", () => {
  assert.equal(normalizeEmojiShortcodes("Deployed :tada: now", noFallback), "Deployed  now");
  const badFallback = deployment({ allowed: ["warning"], fallback: "rocket" });
  assert.equal(normalizeEmojiShortcodes("Go :rocket:", badFallback), "Go ");
});

test("unicode emoji are replaced as one unit, including composed sequences", () => {
  assert.equal(normalizeEmojiShortcodes("Done 🎉", withFallback), "Done :white_check_mark:");
  assert.equal(normalizeEmojiShortcodes("Nice 👍🏽 team 👩‍💻 flag 🇮🇹", withFallback),
    "Nice :white_check_mark: team :white_check_mark: flag :white_check_mark:");
  assert.equal(normalizeEmojiShortcodes("Heart ❤️ ok", noFallback), "Heart  ok");
});

test("text-presentation symbols and plain punctuation are not treated as emoji", () => {
  const text = "Acme™ and © 2026, 10:30:45, ratio a:b:c, #1";
  assert.equal(normalizeEmojiShortcodes(text, withFallback), text);
});

test("adjacent shortcodes and skin-tone modifiers are handled per emoji", () => {
  assert.equal(normalizeEmojiShortcodes(":warning::tada:", withFallback), ":warning::white_check_mark:");
  assert.equal(normalizeEmojiShortcodes("ok :warning::skin-tone-3:", withFallback), "ok :warning::skin-tone-3:");
  assert.equal(normalizeEmojiShortcodes("ok :+1::skin-tone-3:", withFallback), "ok :white_check_mark:");
});

test("inline code and fenced code blocks are left untouched", () => {
  const text = "Run `echo :tada: 🎉` then:\n```\nFoo::bar::baz 🎉 :rocket:\n```\n:rocket:";
  assert.equal(
    normalizeEmojiShortcodes(text, withFallback),
    "Run `echo :tada: 🎉` then:\n```\nFoo::bar::baz 🎉 :rocket:\n```\n:white_check_mark:",
  );
});

test("an emoji-only reply with no fallback normalizes to empty", () => {
  assert.equal(normalizeEmojiShortcodes("🎉 :tada:", noFallback), "");
});

test("allowlist matches shortcodes case-insensitively", () => {
  const deployment = { response: { emoji_shortcodes: { allowed: ["White_Check_Mark", "rocket"], fallback: "Rocket" } } };
  assert.equal(normalizeEmojiShortcodes("Deployed :White_Check_Mark: ok", deployment), "Deployed :white_check_mark: ok");
  assert.equal(normalizeEmojiShortcodes("Party :TADA:", deployment), "Party :rocket:");
  assert.equal(normalizeEmojiShortcodes(":ROCKET::skin-tone-3: go", deployment), ":rocket::skin-tone-3: go");
});

test("keycap emoji are filtered like other unicode emoji", () => {
  const deployment = { response: { emoji_shortcodes: { allowed: ["rocket"] } } };
  assert.equal(normalizeEmojiShortcodes("Step 1\uFE0F\u20E3 done #\u20E3", deployment), "Step  done ");
  assert.equal(normalizeEmojiShortcodes("Step 1 of 3, #2", deployment), "Step 1 of 3, #2");
});
