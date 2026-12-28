import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWalkieFlagWatcher } from "../src/core/walkie-flag-watcher.js";

const silent = { log() {}, warn() {}, error() {} };

function withFlagEnv(flagPath, fn) {
  const prev = process.env.WALKIE_DISABLE_FLAG;
  process.env.WALKIE_DISABLE_FLAG = flagPath;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.WALKIE_DISABLE_FLAG; else process.env.WALKIE_DISABLE_FLAG = prev;
  }
}

test("flag absent at start -> onDesiredChange(true)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "walkie-flag-"));
  const flagPath = path.join(dir, "walkie.disabled");
  const calls = [];
  withFlagEnv(flagPath, () => {
    const w = createWalkieFlagWatcher({ onDesiredChange: (on) => calls.push(on), logger: silent });
    w.start();
    w.stop();
  });
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(calls, [true]);
});

test("flag present at start -> onDesiredChange(false)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "walkie-flag-"));
  const flagPath = path.join(dir, "walkie.disabled");
  writeFileSync(flagPath, "");
  const calls = [];
  withFlagEnv(flagPath, () => {
    const w = createWalkieFlagWatcher({ onDesiredChange: (on) => calls.push(on), logger: silent });
    w.start();
    w.stop();
  });
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(calls, [false]);
});
