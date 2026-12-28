import test from "node:test";
import assert from "node:assert/strict";
import { collapsePaste, expandPastes, lineCount, nextPasteId, pastePlaceholder, referencedPasteIds, shouldCollapsePaste } from "../lib/paste-chips.ts";

test("short pastes stay inline; long or many-line pastes collapse", () => {
  assert.equal(shouldCollapsePaste("hello world"), false);
  assert.equal(shouldCollapsePaste("x".repeat(801)), true);
  assert.equal(shouldCollapsePaste(Array(11).fill("a").join("\n")), true);
  assert.equal(shouldCollapsePaste(Array(10).fill("a").join("\n") + "\n"), false);
});

test("placeholder counts lines and expands back to the original text", () => {
  const text = "line1\nline2\nline3\n";
  assert.equal(lineCount(text), 3);
  const chip = pastePlaceholder(2, text);
  assert.equal(chip, "[Pasted text #2 +3 lines]");
  const pastes = new Map([[2, text]]);
  assert.equal(expandPastes(`see ${chip} and fix`, pastes), `see ${text} and fix`);
  assert.equal(expandPastes("[Pasted text #9 +3 lines] stays", pastes), "[Pasted text #9 +3 lines] stays");
  assert.equal(expandPastes(pastePlaceholder(1, "x".repeat(900)), new Map([[1, "x".repeat(900)]])), "x".repeat(900));
});

test("referenced ids and next id", () => {
  assert.deepEqual([...referencedPasteIds("a [Pasted text #3 +12 lines] b [Pasted text #5]")], [3, 5]);
  assert.equal(nextPasteId(new Map()), 1);
  assert.equal(nextPasteId(new Map([[4, "x"], [2, "y"]])), 5);
});

test("collapsePaste stores long text under the next id and lets short text through", () => {
  const pastes = new Map<number, string>([[3, "older"]]);
  assert.equal(collapsePaste(pastes, "short"), null);
  assert.equal(collapsePaste(pastes, ""), null);
  assert.equal(pastes.size, 1);
  const long = Array(11).fill("row").join("\n");
  assert.equal(collapsePaste(pastes, long), "[Pasted text #4 +11 lines]");
  assert.equal(pastes.get(4), long);
  assert.equal(collapsePaste(pastes, "y".repeat(900)), "[Pasted text #5]");
  assert.equal(expandPastes("a [Pasted text #4 +11 lines] b", pastes), `a ${long} b`);
});
