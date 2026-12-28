import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { loadToolPlugins, buildPluginTools, mergePluginTools } from "../src/runtime/tool-plugins.js";
import { buildTools } from "../src/runtime/tools.js";

function fakeDeployment(dir, configDir) {
  return {
    tools: { plugin_dirs: [dir] },
    __meta: { configPath: path.join(configDir, "deployment.yaml") },
  };
}

test("loads plugin factories from absolute and relative dirs", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "gw-plugins-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  await writeFile(
    path.join(base, "alpha.js"),
    "export default (api) => ({ alpha_tool: { description: 'a', execute: async () => 'ok' } });",
  );
  await writeFile(path.join(base, "notes.md"), "not a plugin");

  const absolute = await loadToolPlugins(fakeDeployment(base, "/nonexistent"));
  assert.equal(absolute.length, 1);
  assert.equal(absolute[0].name, "alpha");

  const relative = await loadToolPlugins({
    tools: { plugin_dirs: [path.basename(base)] },
    __meta: { configPath: path.join(path.dirname(base), "deployment.yaml") },
  });
  assert.equal(relative.length, 1);
});

test("no plugin_dirs config is a no-op", async () => {
  assert.deepEqual(await loadToolPlugins({}), []);
  assert.deepEqual(await loadToolPlugins({ tools: { plugin_dirs: [""] } }), []);
});

test("missing dir and bad export fail loudly", async (t) => {
  await assert.rejects(
    () => loadToolPlugins(fakeDeployment("/nonexistent/plugin/dir", "/tmp")),
    /Tool plugin dir not found/,
  );

  const base = await mkdtemp(path.join(tmpdir(), "gw-plugins-bad-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  await writeFile(path.join(base, "bad.js"), "export const nope = 1;");
  await assert.rejects(
    () => loadToolPlugins(fakeDeployment(base, "/tmp")),
    /must default-export a factory/,
  );
});

test("buildPluginTools merges factories, dedupes, and survives a throwing factory", () => {
  const factories = [
    { name: "one", factory: () => ({ a: { description: "a" }, b: { description: "b-from-one" } }) },
    { name: "two", factory: () => ({ b: { description: "b-from-two" }, c: { description: "c" } }) },
    { name: "boom", factory: () => { throw new Error("boom"); } },
  ];
  const tools = buildPluginTools({ factories, api: {} });
  assert.deepEqual(Object.keys(tools).sort(), ["a", "b", "c"]);
  assert.equal(tools.b.description, "b-from-one");
});

test("factories receive the api object", () => {
  let received = null;
  const factories = [{ name: "spy", factory: (api) => { received = api; return {}; } }];
  const api = { tool: () => {}, z: {}, context: { workspace: "acme" } };
  buildPluginTools({ factories, api });
  assert.equal(received, api);
});

test("plugin definitions can only replace core tools when explicitly enabled", () => {
  const core = { search_docs: { description: "live" }, read_file: { description: "core" } };
  const fixtures = { search_docs: { description: "fixture" }, search_tickets: { description: "fixture" } };

  const safeDefault = mergePluginTools(core, fixtures);
  assert.equal(safeDefault.search_docs.description, "live");
  assert.equal(safeDefault.search_tickets.description, "fixture");

  const benchmark = mergePluginTools(core, fixtures, { allowOverrides: true });
  assert.equal(benchmark.search_docs.description, "fixture");
  assert.equal(benchmark.read_file.description, "core");
});

test("gateway tool wrapper converts undefined tool returns to explicit output", async () => {
  const tools = buildTools({
    context: { platform: "slack", workspace: "test" },
    profile: { can_use_tools: true },
    deployment: {
      __toolPlugins: [{
        name: "undefined-output",
        factory: ({ tool, z }) => ({
          maybe_empty: tool({
            description: "returns undefined",
            inputSchema: z.object({}),
            execute: async () => undefined,
          }),
        }),
      }],
    },
    acl: {
      tools: { enabled: true, allow: ["maybe_empty"] },
    },
  });

  assert.equal(await tools.maybe_empty.execute({}), "(no output)");
});
