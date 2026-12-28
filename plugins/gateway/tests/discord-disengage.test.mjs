import { test } from "node:test";
import assert from "node:assert/strict";
import { DiscordClient } from "../src/platforms/discord/client.js";

function makeClient() {
  // No start() → no Discord connection; just exercises the in-memory counter.
  return new DiscordClient({ deployment: {}, botToken: "x", adminId: "A", sharedSettings: { memory_emojis: ["brain"] } });
}

test("never disengages within the grace window (first 3 exchanges)", () => {
  const c = makeClient();
  const orig = Math.random;
  Math.random = () => 0; // would always trip the probability if it were checked
  try {
    assert.equal(c.shouldDisengageFromBot("chan"), false);
    assert.equal(c.shouldDisengageFromBot("chan"), false);
    assert.equal(c.shouldDisengageFromBot("chan"), false);
  } finally {
    Math.random = orig;
  }
});

test("disengages past the grace window when the roll trips", () => {
  const c = makeClient();
  const orig = Math.random;
  Math.random = () => 0; // always below the ramped chance
  try {
    c.shouldDisengageFromBot("chan"); // 1
    c.shouldDisengageFromBot("chan"); // 2
    c.shouldDisengageFromBot("chan"); // 3 (== grace)
    assert.equal(c.shouldDisengageFromBot("chan"), true); // 4 > grace → disengage
  } finally {
    Math.random = orig;
  }
});

test("a high roll holds off until the ramped chance reaches certainty", () => {
  const c = makeClient();
  const orig = Math.random;
  Math.random = () => 0.999;
  try {
    // grace (1-3) + ramp chances 0.25/0.5/0.75 (counts 4-6) all stay engaged
    for (let i = 0; i < 6; i++) assert.equal(c.shouldDisengageFromBot("chan"), false);
    // count 7: chance = 0.25*4 capped at 1.0 → guaranteed disengage
    assert.equal(c.shouldDisengageFromBot("chan"), true);
  } finally {
    Math.random = orig;
  }
});

test("memory emoji set resolves configured names to unicode", () => {
  const c = makeClient();
  assert.ok(c.memoryEmojiUnicode.has("🧠"));
  assert.ok(!c.memoryEmojiUnicode.has("🔖")); // not configured in this client
});
