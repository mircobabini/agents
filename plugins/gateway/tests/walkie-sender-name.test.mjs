import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWalkieLine } from "../src/platforms/walkie/helpers.js";
import { getWalkieSharedSettings } from "../src/platforms/walkie/config.js";

test("parseWalkieLine extracts the @from: handle", () => {
  const m = parseWalkieLine(JSON.stringify({ from: "4709548f", data: "@from:botd status?" }));
  assert.equal(m.declaredSender, "botd");
  assert.equal(m.from, "4709548f");
});

test("parseWalkieLine declaredSender is null without a handle", () => {
  const m = parseWalkieLine(JSON.stringify({ from: "4b357688", data: "plain message" }));
  assert.equal(m.declaredSender, null);
});

test("known_agents map drops non-string / empty values", () => {
  const s = getWalkieSharedSettings({ enabled: true, known_agents: { "4b357688": "PeerBot", bad: 123, "": "x" } });
  assert.deepEqual(s.knownAgents, { "4b357688": "PeerBot" });
});
