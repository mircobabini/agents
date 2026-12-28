import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { loadPromptSources } from "../src/runtime/prompt-loader.js";

function makeDir() {
  return mkdtempSync(path.join(tmpdir(), "prompt-loader-"));
}

test("expands @include directives relative to the source file", () => {
  const dir = makeDir();
  writeFileSync(path.join(dir, "base.md"), "before\n@include extra.md\nafter");
  writeFileSync(path.join(dir, "extra.md"), "INCLUDED");
  const out = loadPromptSources(path.join(dir, "base.md"));
  assert.match(out, /before\nINCLUDED\nafter/);
});

test("expands Claude Code-style bare @path.md import lines", () => {
  const dir = makeDir();
  mkdirSync(path.join(dir, "prompts"));
  writeFileSync(path.join(dir, "base.md"), "before\n@prompts/rules.md\nafter");
  writeFileSync(path.join(dir, "prompts/rules.md"), "RULES BODY");
  const out = loadPromptSources(path.join(dir, "base.md"));
  assert.match(out, /before\nRULES BODY\nafter/);
});

test("bare @ lines that are not .md paths stay literal", () => {
  const dir = makeDir();
  writeFileSync(path.join(dir, "base.md"), "ping @botley please\n@channel hello");
  const out = loadPromptSources(path.join(dir, "base.md"));
  assert.match(out, /ping @botley please/);
  assert.match(out, /@channel hello/);
});

test("missing imports leave a comment instead of throwing", () => {
  const dir = makeDir();
  writeFileSync(path.join(dir, "base.md"), "@prompts/nope.md");
  const out = loadPromptSources(path.join(dir, "base.md"));
  assert.match(out, /include not found: prompts\/nope\.md/);
});

test("import cycles are skipped, not infinite", () => {
  const dir = makeDir();
  writeFileSync(path.join(dir, "a.md"), "A\n@b.md");
  writeFileSync(path.join(dir, "b.md"), "B\n@a.md");
  const out = loadPromptSources(path.join(dir, "a.md"));
  assert.match(out, /A\nB/);
  assert.match(out, /include cycle skipped/);
});
