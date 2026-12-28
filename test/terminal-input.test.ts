// Typed terminal input: browser keys → input items → herdr calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

process.env.HERDR_BIN = "/bin/false";
register("../scripts/test-ts-loader.mjs", import.meta.url);
const { keyToInput, coalesceInput, batchInput } = await import("../lib/sessions/key-input.ts");
const { planInput } = await import("../lib/sessions/herdr.js");

const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean }> = {}) =>
  keyToInput({ key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

test("keyToInput maps printable, named, and ctrl keys", () => {
  assert.deepEqual(key("1"), { text: "1" });
  assert.deepEqual(key(" "), { text: " " });
  assert.equal(key("Enter"), "Enter");
  assert.equal(key("ArrowUp"), "Up");
  assert.equal(key("Backspace"), "Backspace");
  assert.equal(key("Delete"), "Delete");
  assert.equal(key("Tab", { shiftKey: true }), "S-Tab");
  assert.equal(key("c", { ctrlKey: true }), "C-c");
});

test("keyToInput leaves browser shortcuts alone", () => {
  assert.equal(key("v", { ctrlKey: true }), null);
  assert.equal(key("c", { metaKey: true }), null);
  assert.equal(key("b", { altKey: true }), null);
  assert.equal(key("a", { isComposing: true }), null);
  assert.equal(key("F5"), null);
  assert.equal(key("Shift"), null);
});

test("coalesceInput merges adjacent text runs only", () => {
  assert.deepEqual(coalesceInput([{ text: "h" }, { text: "i" }, "Enter", { text: "x" }]), [{ text: "hi" }, "Enter", { text: "x" }]);
});

test("planInput groups keys, maps raw keys to escapes, and strips control chars from text", () => {
  assert.deepEqual(planInput(["Up", "Up", "Enter"]), [{ kind: "keys", value: ["up", "up", "enter"] }]);
  assert.deepEqual(planInput([{ text: "ab" }, "Delete", { text: "-n" }, "Enter"]), [
    { kind: "text", value: "ab\x1b[3~-n" },
    { kind: "keys", value: ["enter"] },
  ]);
  assert.deepEqual(planInput([{ text: "a\x1b[2Jb\r\nc" }]), [{ kind: "text", value: "a[2Jb\nc" }]);
});

test("planInput rejects unknown keys, bad items, and oversize input", () => {
  assert.throws(() => planInput([]), /non-empty/);
  assert.throws(() => planInput(["F13"]), /key not allowed/);
  assert.throws(() => planInput([42 as unknown as string]), /key names or/);
  assert.throws(() => planInput(Array.from({ length: 65 }, () => "Enter")), /max 64/);
  assert.doesNotThrow(() => planInput([{ text: "x".repeat(100_000) }]));
  assert.throws(() => planInput([{ text: "x".repeat(100_001) }]), /Typed text is 100,001 bytes; the terminal takes up to 100,000 per send/);
});

test("dialogText reaches past the rule above Claude's last question option", async () => {
  const { dialogText } = await import("../lib/sessions/live-status.js");
  const rule = "─".repeat(60);
  const screen = ["❯ ask me", rule, " ☐ Color", "Which color do you like?", "❯ 1. Red", "  2. Type something.", rule, "  3. Chat about this", "Enter to select · ↑/↓ to navigate · Esc to cancel"];
  const text = dialogText(screen) ?? "";
  assert.match(text, /Which color do you like\?/);
  assert.match(text, /1\. Red/);
  assert.match(text, /3\. Chat about this/);
  assert.doesNotMatch(text, /ask me/);
});

test("a paste over 8000 characters splits into requests the input route accepts", async () => {
  const { planInput } = await import("../lib/sessions/herdr" + ".js");
  const paste = "x".repeat(10000);
  const batches = batchInput(coalesceInput([{ text: "ab" }, { text: paste }, "Enter"]));
  assert.ok(batches.length >= 2);
  for (const b of batches) assert.doesNotThrow(() => planInput(b));
  assert.equal(batches.flat().map((it: string | { text: string }) => (typeof it === "string" ? `<${it}>` : it.text)).join(""), `ab${paste}<Enter>`);
});

test("batchInput still splits on item count", () => {
  const batches = batchInput(Array(130).fill("Enter"));
  assert.deepEqual(batches.map((b) => b.length), [64, 64, 2]);
});

test("Option/AltGr characters are typed; Alt+letter stays a shortcut", () => {
  assert.deepEqual(key("@", { altKey: true }), { text: "@" });
  assert.deepEqual(key("[", { altKey: true, ctrlKey: true }), { text: "[" });
  assert.equal(key("b", { altKey: true }), null);
});
