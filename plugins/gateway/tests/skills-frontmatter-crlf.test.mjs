import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFrontmatter } from "../src/runtime/skills/discover.js";

const LF = [
  "---",
  "name: make-poster",
  "description: Render a poster image from a prompt",
  "execution: background",
  "params:",
  "  - name: prompt",
  "    required: true",
  "---",
  "",
  "Body text.",
].join("\n");

test("frontmatter with CRLF line endings parses the same as LF", () => {
  const crlf = LF.replace(/\n/g, "\r\n");
  const { frontmatter, body } = parseFrontmatter(crlf);
  assert.equal(frontmatter.name, "make-poster");
  assert.equal(frontmatter.description, "Render a poster image from a prompt");
  assert.equal(frontmatter.execution, "background");
  assert.deepEqual(frontmatter.params, [{ name: "prompt", required: "true" }]);
  assert.equal(body, "Body text.");
});
