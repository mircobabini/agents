import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFeatureEnv, resolveFeatureStates, type FeatureMeta, type FeatureRow } from "../lib/feature-resolve.ts";

const defs: FeatureMeta[] = [
  { id: "widgets", label: "Widgets", stage: "stable" },
  { id: "widgets.sprockets", label: "Sprockets", stage: "experimental", parent: "widgets" },
  { id: "widgets.sprockets.turbo", label: "Turbo", stage: "beta", parent: "widgets.sprockets", default: true },
  { id: "gadgets", label: "Gadgets", stage: "beta" },
  { id: "legacy", label: "Legacy", stage: "deprecated" },
];

const resolve = (rows: Record<string, FeatureRow> = {}, env = "") =>
  Object.fromEntries(resolveFeatureStates(defs, new Map(Object.entries(rows)), parseFeatureEnv(env)).map((f) => [f.id, f.enabled]));

test("stable defaults on, beta/experimental/deprecated off, children need parents", () => {
  assert.deepEqual(resolve(), {
    widgets: true,
    "widgets.sprockets": false,
    "widgets.sprockets.turbo": false,
    gadgets: false,
    legacy: false,
  });
});

test("an admin override wins over env and defaults", () => {
  const on = { enabled: 1, grandfathered: 0 };
  const off = { enabled: 0, grandfathered: 0 };
  assert.equal(resolve({ gadgets: on }, "-gadgets").gadgets, true);
  assert.equal(resolve({ legacy: on }, "-legacy").legacy, true);
  assert.equal(resolve({ legacy: off }, "+legacy").legacy, false);
  assert.equal(resolve({ widgets: off }).widgets, false);
  assert.equal(resolve({ widgets: off, "widgets.sprockets": on })["widgets.sprockets"], false);
});

test("env turns features on or off when no admin choice exists", () => {
  const r = resolve({}, "widgets.sprockets, -widgets.sprockets.turbo, +gadgets, legacy");
  assert.equal(r["widgets.sprockets"], true);
  assert.equal(r["widgets.sprockets.turbo"], false);
  assert.equal(r.gadgets, true);
  assert.equal(r.legacy, true);
});

test("grandfathered features stay on until an admin says otherwise", () => {
  assert.equal(resolve({ gadgets: { enabled: null, grandfathered: 1 } }).gadgets, true);
  assert.equal(resolve({ gadgets: { enabled: 0, grandfathered: 1 } }).gadgets, false);
});

test("override is reported as null when following the default", () => {
  const states = resolveFeatureStates(defs, new Map([["gadgets", { enabled: 1, grandfathered: 0 }]]), new Map());
  assert.equal(states.find((f) => f.id === "gadgets")!.override, true);
  assert.equal(states.find((f) => f.id === "widgets")!.override, null);
});
