import { test } from "node:test";
import assert from "node:assert/strict";
import { createPlatformControl } from "../src/core/platform-control.js";

const silent = { log() {}, warn() {}, error() {} };

// A bad deploymentId makes the enable-time config reload throw; the control
// core then falls back to the in-memory config. With walkie disabled there,
// enable must be a clean no-op (no spawn, stays down).
const BAD_ID = "__nonexistent-deployment__";

test("walkieConfigured reflects deployment config", () => {
  const on = createPlatformControl({ deployment: { platforms: { walkie: { enabled: true } } }, deploymentId: BAD_ID, logger: silent });
  const off = createPlatformControl({ deployment: { platforms: { walkie: { enabled: false } } }, deploymentId: BAD_ID, logger: silent });
  assert.equal(on.walkieConfigured(), true);
  assert.equal(off.walkieConfigured(), false);
});

test("disable on a never-started control is a clean no-op", async () => {
  const control = createPlatformControl({ deployment: { platforms: {} }, deploymentId: BAD_ID, logger: silent });
  await control.setWalkieEnabled(false);
  await control.settled();
  assert.equal(control.isWalkieRunning(), false);
});

test("overlapping toggles serialize without throwing", async () => {
  const control = createPlatformControl({ deployment: { platforms: { walkie: { enabled: false } } }, deploymentId: BAD_ID, logger: silent });
  control.setWalkieEnabled(true);
  control.setWalkieEnabled(false);
  control.setWalkieEnabled(true);
  await control.settled();
  assert.equal(control.isWalkieRunning(), false);
});
