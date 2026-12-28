// Pulse rules for the inbox avatar outline (lib/inbox-state.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type * as StateModule from "../lib/inbox-state";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const { isNewUpdate, pulseDelay, PULSE_GAP_MS }: typeof StateModule = await import("../lib/inbox-state" + ".ts");

test("the first update of a watched turn pulses; a stamp found on mount is only a baseline", () => {
  assert.equal(isNewUpdate(undefined, 1000), false, "mounted mid-turn (reload): baseline, no animation");
  assert.equal(isNewUpdate(null, 1000), true, "working/null → working/T: a one-text-part reply still pulses");
  assert.equal(isNewUpdate(null, null), false);
  assert.equal(isNewUpdate(1000, 1000), false, "same stamp");
  assert.equal(isNewUpdate(1000, 2000), true);
});

test("updates inside the gap wait for one trailing pulse instead of being dropped", () => {
  assert.equal(pulseDelay(0, 50_000), 0);
  assert.equal(pulseDelay(10_000, 10_000 + PULSE_GAP_MS), 0);
  assert.equal(pulseDelay(10_000, 15_000), PULSE_GAP_MS - 5_000);
});
