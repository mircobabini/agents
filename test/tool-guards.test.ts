// Plugin guards around core file-writing tools (lib/plugins/tool-guards.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ToolGuardsModule from "../lib/plugins/tool-guards";
import type { DbWorkspace } from "../lib/workspaces";

const base = mkdtempSync(join(tmpdir(), "tool-guards-"));
process.env.DATA_DIR = join(base, "data");
mkdirSync(process.env.DATA_DIR);
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { FILE_WRITE_TOOLS, guardFileWriteTools, readWorkspaceText, normalizeToolPath }: typeof ToolGuardsModule =
  await import("../lib/plugins/tool-guards" + ".ts");

after(() => rmSync(base, { recursive: true, force: true }));

type Call = { tool: string; input: unknown; options: unknown };
function toolset(result: (name: string) => unknown = () => ({ ok: true })) {
  const calls: Call[] = [];
  const make = (name: string) => ({
    description: `${name} tool`,
    execute: async (input: unknown, options?: unknown) => {
      calls.push({ tool: name, input, options });
      return result(name);
    },
  });
  const tools: Record<string, unknown> = Object.fromEntries(FILE_WRITE_TOOLS.map((n) => [n, make(n)]));
  tools.readFile = make("readFile");
  return { tools, calls };
}
const run = (tools: Record<string, unknown>, name: string, input: unknown, options?: unknown) =>
  (tools[name] as { execute: (i: unknown, o?: unknown) => Promise<unknown> }).execute(input, options);

test("a before guard can block every file-write tool without running it", async () => {
  const { tools, calls } = toolset();
  const seen: string[] = [];
  const guarded = guardFileWriteTools(tools, {
    before: (tool, input) => {
      seen.push(tool);
      return input.path === "artifacts/blocked.txt" ? `no ${tool}` : null;
    },
  });
  for (const name of FILE_WRITE_TOOLS) {
    assert.deepEqual(await run(guarded, name, { path: "artifacts/blocked.txt" }), { error: `no ${name}` });
  }
  assert.deepEqual(seen, [...FILE_WRITE_TOOLS]);
  assert.equal(calls.length, 0);
});

test("an allowed call runs the original tool with the same input and options", async () => {
  const { tools, calls } = toolset();
  const guarded = guardFileWriteTools(tools, { before: () => null });
  const input = { path: "notes/a.md", content: "hi" };
  const options = { toolCallId: "call-1" };
  assert.deepEqual(await run(guarded, "writeFile", input, options), { ok: true });
  assert.deepEqual(calls, [{ tool: "writeFile", input, options }]);
});

test("tools outside the file-write set, other properties, and the input object are left alone", async () => {
  const { tools, calls } = toolset();
  const guarded = guardFileWriteTools(tools, { before: () => "blocked" });
  assert.equal(guarded.readFile, tools.readFile);
  assert.deepEqual(await run(guarded, "readFile", { path: "x" }), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal((guarded.writeFile as { description: string }).description, "writeFile tool");
  assert.notEqual(guarded.writeFile, tools.writeFile);
  assert.deepEqual(await run(tools, "writeFile", {}), { ok: true });
});

test("missing tools and tools without execute are skipped", () => {
  const passive = { description: "no execute" };
  const guarded = guardFileWriteTools({ writeFile: passive } as Record<string, unknown>, { before: () => "blocked" });
  assert.equal(guarded.writeFile, passive);
  assert.equal("patchFile" in guarded, false);
});

test("a null or undefined input reaches the guard as an empty object", async () => {
  const { tools } = toolset();
  const inputs: unknown[] = [];
  const guarded = guardFileWriteTools(tools, { before: (_tool, input) => (inputs.push(input), null) });
  await run(guarded, "writeFile", null);
  await run(guarded, "patchFile", undefined);
  assert.deepEqual(inputs, [{}, {}]);
});

test("an after hook appends a warning to successful object results only", async () => {
  const results: Record<string, unknown> = {
    writeFile: { ok: true, path: "a.md" },
    patchFile: { error: "patch failed" },
    editFile: "plain string",
    updateArtifact: null,
  };
  const resultFor = (name: string) => (name in results ? results[name] : { ok: true });
  const { tools } = toolset(resultFor);
  const afterCalls: string[] = [];
  const guarded = guardFileWriteTools(tools, {
    after: (tool, input, result) => {
      afterCalls.push(tool);
      assert.deepEqual(result, resultFor(tool));
      return input.path === "quiet.md" ? null : "check the rhyme scheme";
    },
  });
  assert.deepEqual(await run(guarded, "writeFile", { path: "a.md" }), {
    ok: true,
    path: "a.md",
    warning: "check the rhyme scheme",
  });
  assert.deepEqual(await run(guarded, "patchFile", { path: "a.md" }), { error: "patch failed" });
  assert.equal(await run(guarded, "editFile", { path: "a.md" }), "plain string");
  assert.equal(await run(guarded, "updateArtifact", { path: "a.md" }), null);
  assert.deepEqual(await run(guarded, "patchArtifact", { path: "quiet.md" }), { ok: true });
  assert.deepEqual(afterCalls, ["writeFile", "patchArtifact"]);
});

test("normalizeToolPath strips leading slashes and ./ but keeps inner segments", () => {
  assert.equal(normalizeToolPath("/artifacts/song.txt"), "artifacts/song.txt");
  assert.equal(normalizeToolPath("./notes/a.md"), "notes/a.md");
  assert.equal(normalizeToolPath(".//notes/a.md"), "notes/a.md");
  assert.equal(normalizeToolPath("  ///a.md  "), "a.md");
  assert.equal(normalizeToolPath("notes/./a.md"), "notes/./a.md");
  assert.equal(normalizeToolPath("../a.md"), "../a.md");
  assert.equal(normalizeToolPath(undefined), "");
  assert.equal(normalizeToolPath(""), "");
});

test("readWorkspaceText reads inside the workspace and returns null for missing, escaping, or absent workspaces", () => {
  const root = join(base, "acme");
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes", "draft.txt"), "draft one");
  writeFileSync(join(base, "outside.txt"), "outside");
  const workspace: DbWorkspace = {
    id: "ws-1",
    name: "acme",
    kind: "linked",
    root_path: root,
    manifest_id: null,
    agent_id: null,
    status: "ready",
    meta: "{}",
    created_by: 1,
    created_at: "2026-01-01T00:00:00Z",
    last_used_at: null,
  };
  assert.equal(readWorkspaceText(workspace, "notes/draft.txt"), "draft one");
  assert.equal(readWorkspaceText(workspace, "notes/missing.txt"), null);
  assert.equal(readWorkspaceText(workspace, "../outside.txt"), null);
  assert.equal(readWorkspaceText(workspace, "notes"), null);
  assert.equal(readWorkspaceText(null, "notes/draft.txt"), null);
  assert.equal(readWorkspaceText(undefined, "notes/draft.txt"), null);
});
