import assert from "node:assert/strict";
import test from "node:test";

import { resolveToolCallBudget, wrapToolsWithCallBudget } from "../src/runtime/tool-call-budget.js";
import { wrapToolsWithRepeatGuard } from "../src/runtime/repeat-call-guard.js";

function countingTool() {
  const tool = { description: "x", inputSchema: {}, calls: 0 };
  tool.execute = async (input) => {
    tool.calls += 1;
    return `ok ${input.id}`;
  };
  return tool;
}

test("one step asking for many parallel calls runs only up to the budget", async () => {
  const lookup = countingTool();
  const save = countingTool();
  const exceeded = [];
  const tools = wrapToolsWithCallBudget({ lookup, save }, { limit: 5, onExceeded: (info) => exceeded.push(info) });
  const results = await Promise.all(Array.from({ length: 200 }, (_, id) =>
    (id % 2 ? tools.save : tools.lookup).execute({ id })));

  assert.equal(lookup.calls + save.calls, 5);
  assert.deepEqual(results.slice(0, 5), ["ok 0", "ok 1", "ok 2", "ok 3", "ok 4"]);
  assert.ok(results.slice(5).every((text) => /limit of 5 tool calls/.test(text)));
  assert.deepEqual(exceeded, [{ name: "save", limit: 5 }], "reported once");
});

test("a failed call counts and its error still propagates", async () => {
  const tools = wrapToolsWithCallBudget({ broken: { execute: async () => { throw new Error("boom"); } } }, { limit: 1 });
  await assert.rejects(tools.broken.execute({}), /boom/);
  assert.match(await tools.broken.execute({}), /limit of 1 tool calls/);
});

test("calls stopped by the repeat guard do not use the budget", async () => {
  const lookup = countingTool();
  const tools = wrapToolsWithRepeatGuard(wrapToolsWithCallBudget({ lookup }, { limit: 2 }), { limit: 1 });
  await tools.lookup.execute({ id: 1 });
  assert.match(await tools.lookup.execute({ id: 1 }), /Repeat call blocked/);
  assert.equal(await tools.lookup.execute({ id: 2 }), "ok 2");
  assert.match(await tools.lookup.execute({ id: 3 }), /limit of 2 tool calls/);
});

test("no limit by default, and tools without execute pass through", () => {
  for (const value of [undefined, null, "", 0, -1, "many"]) {
    assert.equal(resolveToolCallBudget({ loop: { max_tool_calls: value } }), 0);
  }
  assert.equal(resolveToolCallBudget({}), 0);
  assert.equal(resolveToolCallBudget({ loop: { max_tool_calls: "80" } }), 80);
  const tools = { provider: { type: "provider" } };
  assert.equal(wrapToolsWithCallBudget(tools, { limit: 0 }), tools);
  assert.equal(wrapToolsWithCallBudget(tools, { limit: 1 }).provider, tools.provider);
});
