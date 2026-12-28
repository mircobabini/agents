import { test } from "node:test";
import assert from "node:assert/strict";
import { extractFallbackParams, recentlyRanSkill } from "../src/runtime/skills/index.js";

const STOCK = { name: "stock-research", params: ["TICKER", "PEERS"] };
const COUNCIL = { name: "council-of-agents", params: ["TOPIC"] };

test("bare ticker after 'on' maps to the first declared param", () => {
  // The exact 2026-06-09 failure: classifier matched the skill, dropped QQQ.
  assert.deepEqual(
    extractFallbackParams("run the stock-research skill on QQQ", STOCK),
    { TICKER: "QQQ" },
  );
  assert.deepEqual(
    extractFallbackParams("kick off stock research on NVDA AMD", STOCK),
    { TICKER: "NVDA", PEERS: "AMD" },
  );
});

test("single-param skill consumes the full remainder", () => {
  assert.deepEqual(
    extractFallbackParams("use the council-of-agents skill on Should I try to dress better?", COUNCIL),
    { TOPIC: "Should I try to dress better" },
  );
});

test("no directive shape or no remainder returns empty", () => {
  assert.deepEqual(extractFallbackParams("run the stock-research skill", STOCK), {});
  assert.deepEqual(extractFallbackParams("what params does stock-research take?", STOCK), {});
  assert.deepEqual(extractFallbackParams("", STOCK), {});
  assert.deepEqual(extractFallbackParams("run it on QQQ", { name: "stock-research", params: [] }), {});
});

test("re-trigger guard matches only the gateway's run announcement", () => {
  const announced = [{ role: "assistant", content: "Running `acme-screenshots` — :x: to undo (kill anytime)." }];
  const coached = [{ role: "assistant", content: "Use the *acme-screenshots* skill: \"use the acme-screenshots skill to …\"" }];
  assert.equal(recentlyRanSkill(announced, "acme-screenshots"), true);
  assert.equal(recentlyRanSkill(coached, "acme-screenshots"), false);
});
