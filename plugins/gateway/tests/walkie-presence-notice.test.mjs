import { test } from "node:test";
import assert from "node:assert/strict";
import { isWalkiePresenceNotice } from "../src/platforms/walkie/helpers.js";

test("join/leave notices forwarded by a peer are presence notices", () => {
  for (const t of ["peer left", "peer joined", "peerbot joined.", "@from:peerbot humanpeer left", "@4709548f peer left the channel"]) {
    assert.equal(isWalkiePresenceNotice(t), true, t);
  }
});

test("real messages are not presence notices", () => {
  for (const t of ["", null, "peer left early, can you pick this up?", "who left?", "I joined the call", "left", "🫡"]) {
    assert.equal(isWalkiePresenceNotice(t), false, String(t));
  }
});
