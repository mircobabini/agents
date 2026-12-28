import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeParams, discoverSkills } from "../src/runtime/skills/discover.js";

test("normalizeParams: strings stay required (back-compat), objects are optional by default", () => {
  const legacy = normalizeParams(["URL", "TITLE"]);
  assert.deepEqual(legacy.params, ["URL", "TITLE"]);
  assert.deepEqual(legacy.required_params, ["URL", "TITLE"]);

  const mixed = normalizeParams([
    "URL",
    { name: "INCLUDE_CLOSED", description: "true to include closed items" },
    { name: "FORMAT", required: true },
    { bogus: "no-name-entry" },
  ]);
  assert.deepEqual(mixed.params, ["URL", "INCLUDE_CLOSED", "FORMAT"]);
  assert.deepEqual(mixed.required_params, ["URL", "FORMAT"]);

  assert.deepEqual(normalizeParams(undefined), { params: [], required_params: [] });
});

test("discoverSkills exposes required_params for both frontmatter shapes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skills-"));

  await mkdir(join(dir, "flags-only"));
  await writeFile(join(dir, "flags-only", "SKILL.md"), [
    "---",
    "description: report with optional flags",
    "execution: background",
    "params:",
    "  - name: INCLUDE_CLOSED",
    "    description: include closed items",
    "---",
    "Body.",
  ].join("\n"));

  await mkdir(join(dir, "needs-url"));
  await writeFile(join(dir, "needs-url", "SKILL.md"), [
    "---",
    "description: needs a url",
    "execution: background",
    "params: [URL]",
    "---",
    "Body.",
  ].join("\n"));

  const skills = await discoverSkills(dir);
  const flags = skills.find((s) => s.name === "flags-only");
  const needsUrl = skills.find((s) => s.name === "needs-url");

  // A flags-only skill must not be treated as requiring a main param — this
  // exact shape made the intent path silently drop a matched suggestion.
  assert.deepEqual(flags.params, ["INCLUDE_CLOSED"]);
  assert.deepEqual(flags.required_params, []);

  assert.deepEqual(needsUrl.params, ["URL"]);
  assert.deepEqual(needsUrl.required_params, ["URL"]);
});
