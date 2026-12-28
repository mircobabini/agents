// Decision card Chat button keeps the unsent draft (lib/decision-reply.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { withDecisionReply } from "../lib/decision-reply.ts";

const pre = "Re: Decision #3 (Fix the button) — ";

test("an empty draft gets the reply prefix, ready to type after", () => {
  assert.equal(withDecisionReply("", pre), pre);
  assert.equal(withDecisionReply("  \n", pre), pre);
});

test("a draft stays below the reply line", () => {
  assert.equal(withDecisionReply("half a thought", pre), "Re: Decision #3 (Fix the button) —\nhalf a thought");
  assert.equal(withDecisionReply("line one\nline two", pre), "Re: Decision #3 (Fix the button) —\nline one\nline two");
});

test("a draft replying to another card swaps its prefix and keeps the text", () => {
  assert.equal(withDecisionReply("Re: Decision #1 (Old one) — my note", pre), "Re: Decision #3 (Fix the button) —\nmy note");
  assert.equal(withDecisionReply("Re: Decision #1 (Old one) —\nmy note\nmore", pre), "Re: Decision #3 (Fix the button) —\nmy note\nmore");
  assert.equal(withDecisionReply("Re: Decision #2 (Task): need a hand", pre), "Re: Decision #3 (Fix the button) —\nneed a hand");
});

test("clicking the same card twice doesn't stack prefixes", () => {
  const once = withDecisionReply("draft", pre);
  assert.equal(withDecisionReply(once, pre), once);
  assert.equal(withDecisionReply(pre, pre), pre);
});

test("titles with parentheses keep the user's text intact", () => {
  const p = "Re: Decision #4 (Ship (A) or B) — ";
  assert.equal(withDecisionReply("Re: Decision #4 (Ship (A) or B) — go", p), "Re: Decision #4 (Ship (A) or B) —\ngo");
});

test("action card prefix (colon form) works the same way", () => {
  const p = "Re: Decision #5 (Rotate key): ";
  assert.equal(withDecisionReply("", p), p);
  assert.equal(withDecisionReply("done already?", p), "Re: Decision #5 (Rotate key):\ndone already?");
});

test("text that only mentions a decision mid-draft is left alone", () => {
  assert.equal(withDecisionReply("see Re: Decision #1 (x) — y", pre), "Re: Decision #3 (Fix the button) —\nsee Re: Decision #1 (x) — y");
});

test("titles holding '):' or ') —' swap cleanly and don't stack", () => {
  const odd = "Re: Decision #2 (Fix (x): y) — ";
  const dash = "Re: Decision #4 (Ship (A) — or B) — ";
  const fresh = "Re: Decision #3 (New) — ";
  // Same card twice.
  const once = withDecisionReply("draft", odd);
  assert.equal(once, "Re: Decision #2 (Fix (x): y) —\ndraft");
  assert.equal(withDecisionReply(once, odd), once);
  const d1 = withDecisionReply("draft", dash);
  assert.equal(withDecisionReply(d1, dash), d1);
  // Swapping to another card after the button wrote the line.
  assert.equal(withDecisionReply(once, fresh), "Re: Decision #3 (New) —\ndraft");
  assert.equal(withDecisionReply(d1, fresh), "Re: Decision #3 (New) —\ndraft");
  // Typed inline with the answer: the same-line form still swaps (lazy, so the title must not hold the separator).
  assert.equal(withDecisionReply("Re: Decision #1 (Plain) — my note", fresh), "Re: Decision #3 (New) —\nmy note");
});
