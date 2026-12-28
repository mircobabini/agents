import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import * as path from "node:path";
import ts from "typescript";
import type * as Hooks from "../lib/plugins/hooks";
import type * as Registry from "../lib/plugins/registry";

function fixture() {
  const context = createContext({ console: { log() {}, warn() {} }, process: { cwd: () => "/example" } });
  let registrations = 0;
  let hooks: typeof Hooks;
  const plugin = { name: "example", register(addFilter: typeof Hooks.addFilter) {
    registrations++;
    addFilter("test:values", (values: string[]) => [...values, "plugin"]);
  } };
  function evaluate<T>(file: string): T {
    const exports = {};
    const compiled = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const execute = runInContext(`(function(require, exports) { ${compiled}\n })`, context);
    execute((name: string) => {
      if (name === "./hooks" || name === "@/lib/plugins/hooks") return hooks;
      if (name === "@/generated/external-plugins.server") return { EXTERNAL_PLUGIN_IMPORTS: {} };
      if (name === "@/plugins/voices") return { default: plugin };
      if (name === "node:fs") return { existsSync: () => true, readFileSync: () => '["voices"]' };
      if (name === "node:path") return path;
      throw new Error(`unexpected import ${name}`);
    }, exports);
    return exports as T;
  }
  return {
    context,
    evaluate,
    loadHooks: () => (hooks = evaluate<typeof Hooks>("lib/plugins/hooks.ts")),
    registrations: () => registrations,
  };
}

test("plugin registry and hook callbacks survive module re-evaluation without double registration", () => {
  const f = fixture();
  const firstHooks = f.loadHooks();
  const first = f.evaluate<typeof Registry>("lib/plugins/registry.ts");
  const secondHooks = f.loadHooks();
  const second = f.evaluate<typeof Registry>("lib/plugins/registry.ts");
  assert.equal(f.registrations(), 1);
  assert.equal(first.getPlugins(), second.getPlugins());
  assert.equal(second.loadPlugins(), first.getPlugins());
  assert.equal(JSON.stringify(firstHooks.applyFilters("test:values", [])), '["plugin"]');
  assert.equal(JSON.stringify(secondHooks.applyFilters("test:values", [])), '["plugin"]');
  firstHooks.addAction("test:action", () => { called++; });
  let called = 0;
  secondHooks.doAction("test:action");
  assert.equal(called, 1);
  const isolated = fixture();
  const isolatedHooks = isolated.loadHooks();
  assert.deepEqual(isolatedHooks.applyFilters("test:values", []), []);
  isolated.evaluate<typeof Registry>("lib/plugins/registry.ts");
  assert.equal(isolated.registrations(), 1);
});

test("a browser-side import does not mark the server registry initialized", () => {
  const f = fixture();
  f.loadHooks();
  runInContext("globalThis.window = {}", f.context);
  const registry = f.evaluate<typeof Registry>("lib/plugins/registry.ts");
  assert.equal(f.registrations(), 0);
  runInContext("delete globalThis.window", f.context);
  registry.loadPlugins();
  assert.equal(f.registrations(), 1);
});

for (const runtime of ["server", "browser"]) {
  test(`UI hooks register once across module re-evaluation in the ${runtime}`, () => {
    const f = fixture();
    if (runtime === "browser") runInContext("globalThis.window = {}", f.context);
    const modules = [
      ["plugins/feeds/hooks.ts", "registerFeedsHooks"],
      ["components/scheduler/hooks.ts", "registerSchedulerHooks"],
      ["components/jobs/hooks.ts", "registerJobsHooks"],
    ];
    const first = f.loadHooks();
    for (let evaluation = 0; evaluation < 3; evaluation++) {
      const hooks = f.loadHooks();
      assert.equal(hooks.registeredHookGroups, first.registeredHookGroups);
      for (const [file, register] of modules) {
        const exports = f.evaluate<Record<string, () => void>>(file);
        exports[register]();
        exports[register]();
      }
      for (const name of ["sidebar:menuItems", "sidebar:views"]) {
        const items = hooks.applyFilters<Array<{ id: string }>>(name, []);
        assert.deepEqual(Array.from(items, (item) => item.id), ["feeds", "scheduler", "jobs"]);
      }
      const widgets = hooks.applyFilters<Array<{ id: string }>>("dashboard:widgets", []);
      assert.deepEqual(Array.from(widgets, (item) => item.id), ["feeds", "scheduler"]);
    }
  });
}
