import { test } from "node:test";
import assert from "node:assert/strict";
import { extractMarkdownSegments } from "../src/runtime/markdown-tables.js";

test("text trimming is optional and whitespace-only segments are always dropped", () => {
  const table = "| A | B |\n|---|---|\n| 1 | 2 |";
  const markdown = `  nested text  \n${table}\n \t \n${table}\n  trailing text  `;
  for (const trimText of [false, true]) {
    const segments = extractMarkdownSegments(markdown, { trimText });
    assert.deepEqual(segments.map((segment) => segment.type), ["text", "table", "table", "text"]);
    assert.equal(segments[0].text, trimText ? "nested text" : "  nested text  ");
    assert.equal(segments[3].text, trimText ? "trailing text" : "  trailing text  ");
  }
});

test("inline marker spans do not swallow following tables or prose", () => {
  for (const line of ["```npm test``` runs it.", "~~~npm test~~~ runs it.", "```info`text"]) {
    const segments = extractMarkdownSegments(`${line}\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nDone.`);
    assert.deepEqual(segments.map((segment) => segment.type), ["text", "table", "text"]);
    assert.equal(segments[0].text, line);
    assert.deepEqual(segments[1].rows, [["1", "2"]]);
    assert.equal(segments[2].text, "Done.");
  }
});

test("multiline fences still preserve their info strings and contents", () => {
  for (const opening of ["```npm test", "~~~info`text", "````js"]) {
    const marker = opening.match(/^[`~]+/)[0];
    const [segment] = extractMarkdownSegments(`${opening}\nbody\n${marker}`);
    assert.equal(segment.type, "code");
    assert.equal(segment.opening, opening);
    assert.equal(segment.content, "body");
    assert.equal(segment.closed, true);
  }
});
