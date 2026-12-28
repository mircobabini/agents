import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFrontmatter } from "../src/runtime/skills/discover.js";

test("inline flow arrays parse to arrays (2026-06-10 stock-research regression)", () => {
  // params: [TICKER, PEERS] parsed as a string, so the skill registered with
  // no params and "run the stock-research skill on QQQ" asked for input.
  const { frontmatter } = parseFrontmatter([
    "---",
    "model: sonnet",
    "description: Full stock analysis",
    "tags: [investing, acme-news, favorite]",
    "params: [TICKER, PEERS]",
    "agents: [claude-code, codex]",
    "execution: background",
    "---",
    "Body here.",
  ].join("\n"));

  assert.deepEqual(frontmatter.params, ["TICKER", "PEERS"]);
  assert.deepEqual(frontmatter.tags, ["investing", "acme-news", "favorite"]);
  assert.deepEqual(frontmatter.agents, ["claude-code", "codex"]);
  assert.equal(frontmatter.execution, "background");
});

test("single-param inline array and empty array", () => {
  const { frontmatter } = parseFrontmatter("---\nparams: [URL]\nempty: []\n---\nx");
  assert.deepEqual(frontmatter.params, ["URL"]);
  assert.deepEqual(frontmatter.empty, []);
});

test("block-style arrays still parse", () => {
  const { frontmatter } = parseFrontmatter([
    "---",
    "gate_patterns:",
    '  - "(?=.*\\breview)(?=.*github\\.com)"',
    '  - "(?=.*\\bpr[- ]?review)"',
    "params: [URL, REPO, PR]",
    "---",
    "x",
  ].join("\n"));
  assert.equal(frontmatter.gate_patterns.length, 2);
  assert.deepEqual(frontmatter.params, ["URL", "REPO", "PR"]);
});

test("quoted scalars and integers unaffected", () => {
  const { frontmatter } = parseFrontmatter('---\ndescription: "Quoted, with comma"\ntimeout: 45\n---\nx');
  assert.equal(frontmatter.description, "Quoted, with comma");
  assert.equal(frontmatter.timeout, 45);
});
