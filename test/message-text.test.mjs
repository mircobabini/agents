import assert from "node:assert/strict";
import test from "node:test";
import { storedMessageText } from "../lib/message-text.ts";

test("storedMessageText joins non-empty text parts and trims", () => {
  const parts = [
    { type: "text", text: "  hello" },
    { type: "tool-x", text: "ignored" },
    { type: "text", text: "" },
    { type: "text", text: "world  " },
  ];
  assert.equal(storedMessageText(JSON.stringify(parts)), "hello\nworld");
});

test("storedMessageText returns empty for bad JSON or non-array parts", () => {
  assert.equal(storedMessageText("not json"), "");
  assert.equal(storedMessageText("{}"), "");
  assert.equal(storedMessageText("null"), "");
  assert.equal(storedMessageText("[]"), "");
});
