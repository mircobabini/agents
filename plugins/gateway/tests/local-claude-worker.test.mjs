import test from "node:test";
import assert from "node:assert/strict";
import { resolveEffort } from "../src/runtime/skills/workers/local-claude.js";
import { getModelDefinition } from "../src/providers/catalog.js";

test("skill effort accepts CLI levels and drops junk", () => {
  assert.equal(resolveEffort("medium"), "medium");
  assert.equal(resolveEffort(" High "), "high");
  assert.equal(resolveEffort(undefined), null);
  assert.equal(resolveEffort("turbo"), null);
});

test("catalog knows Opus 5.5", () => {
  const def = getModelDefinition("claude-opus-5-5");
  assert.equal(def.provider, "anthropic");
  assert.equal(def.noTemperature, true);
});
