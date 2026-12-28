// Legacy (no-workspace) file tools: the allowed-roots read guard and the data-dir write guard
// (lib/tools/helpers.ts isPathAllowed, lib/tools/files.ts createFileTools).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as HelpersModule from "../lib/tools/helpers";
import type * as FilesModule from "../lib/tools/files";

const base = mkdtempSync(join(tmpdir(), "file-tools-paths-"));
const dataDir = join(base, "data");
const sibling = join(base, "data-private");
const outside = join(base, "outside");
for (const d of [dataDir, join(dataDir, "notes", "sub"), sibling, outside]) mkdirSync(d, { recursive: true });
writeFileSync(join(dataDir, "notes", "acme.md"), "line 1\nline 2\nline 3\n");
writeFileSync(join(sibling, "secret.txt"), "sibling secret");
writeFileSync(join(outside, "secret.txt"), "outside secret");
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { isPathAllowed }: typeof HelpersModule = await import("../lib/tools/helpers" + ".ts");
const { createFileTools }: typeof FilesModule = await import("../lib/tools/files" + ".ts");

after(() => rmSync(base, { recursive: true, force: true }));

type Exec = (input: unknown, options?: unknown) => Promise<Record<string, unknown>>;
const tools = createFileTools() as unknown as Record<string, { execute: Exec }>;
const run = (name: string, input: unknown) => tools[name].execute(input, { toolCallId: "t1", messages: [] });

// ─── isPathAllowed ───

test("isPathAllowed accepts paths under the data dir and the vhosts root", () => {
  assert.equal(isPathAllowed(join(dataDir, "notes", "acme.md")), true);
  assert.equal(isPathAllowed(dataDir), true);
  assert.equal(isPathAllowed("/var/www/vhosts/example.com/httpdocs/index.php"), true);
});

test("isPathAllowed rejects paths outside every allowed root", () => {
  assert.equal(isPathAllowed(join(outside, "secret.txt")), false);
  assert.equal(isPathAllowed("/etc/passwd"), false);
  assert.equal(isPathAllowed(""), false);
  assert.equal(isPathAllowed("notes/acme.md"), false, "relative paths aren't under an absolute root");
  assert.equal(isPathAllowed("/var/www/vhosts"), false, "the vhosts root itself needs its trailing slash");
});

test("isPathAllowed rejects any '..' segment, even one that resolves back inside", () => {
  assert.equal(isPathAllowed(`${dataDir}/../outside/secret.txt`), false);
  assert.equal(isPathAllowed(`${dataDir}/notes/../notes/acme.md`), false);
  assert.equal(isPathAllowed("/var/www/vhosts/../../../etc/shadow"), false);
});

test("isPathAllowed collapses repeated slashes before the root check", () => {
  assert.equal(isPathAllowed(dataDir.replace(/\//g, "//") + "//notes/acme.md"), true);
  assert.equal(isPathAllowed("/var//www///vhosts/example.com/a.txt"), true);
});

test("isPathAllowed rejects a sibling dir that shares the data dir's name prefix", { todo: "root match is a bare startsWith, so <dataDir>-private/... passes" }, () => {
  assert.equal(isPathAllowed(join(sibling, "secret.txt")), false);
});

// ─── readFile / listDirectory ───

test("readFile returns content, total line count and truncation for an allowed path", async () => {
  const res = await run("readFile", { path: join(dataDir, "notes", "acme.md"), maxLines: 2 });
  assert.deepEqual(res, { content: "line 1\nline 2", lines: 4, truncated: true });
  const full = await run("readFile", { path: join(dataDir, "notes", "acme.md"), maxLines: 200 });
  assert.equal(full.truncated, false);
  assert.equal(full.content, "line 1\nline 2\nline 3\n");
});

test("readFile denies paths outside the allowed roots without reading them", async () => {
  for (const path of [join(outside, "secret.txt"), `${dataDir}/../outside/secret.txt`, "/etc/hostname"]) {
    const res = await run("readFile", { path, maxLines: 200 });
    assert.deepEqual(res, { error: `Path not allowed: ${path}` }, path);
  }
});

test("readFile reports a missing allowed file as a read error, not a crash", async () => {
  const path = join(dataDir, "nope.md");
  assert.deepEqual(await run("readFile", { path, maxLines: 10 }), { error: `Could not read file: ${path}` });
});

test("listDirectory lists dirs first with trailing slashes, then files, and denies outside paths", async () => {
  writeFileSync(join(dataDir, "notes", "b.md"), "");
  const res = await run("listDirectory", { path: join(dataDir, "notes") });
  assert.equal(res.count, 3);
  assert.deepEqual(res.items, [
    { name: "sub/", type: "directory" },
    { name: "acme.md", type: "file" },
    { name: "b.md", type: "file" },
  ]);
  assert.deepEqual(await run("listDirectory", { path: outside }), { error: `Path not allowed: ${outside}` });
});

// ─── writeFile ───

test("writeFile writes relative paths under the data dir and creates parent dirs", async () => {
  const res = await run("writeFile", { path: "drafts/new/botley.md", content: "hello" });
  const expected = `${dataDir}/drafts/new/botley.md`;
  assert.deepEqual(res, { success: true, path: expected });
  assert.equal(readFileSync(expected, "utf8"), "hello");
});

test("writeFile accepts an absolute path inside the data dir", async () => {
  const path = join(dataDir, "notes", "abs.md");
  assert.deepEqual(await run("writeFile", { path, content: "x" }), { success: true, path });
  assert.equal(readFileSync(path, "utf8"), "x");
});

test("writeFile refuses absolute paths outside the data dir", async () => {
  const path = join(outside, "planted.txt");
  assert.deepEqual(await run("writeFile", { path, content: "x" }), { error: `Can only write to ${dataDir}.` });
  assert.equal(existsSync(path), false);
});

test("writeFile refuses '..' traversal out of the data dir", { todo: "the write guard is a bare startsWith(DATA_DIR) with no '..' or realpath check, so <dataDir>/../x escapes" }, async () => {
  const escaped = join(outside, "traversal.txt");
  const res = await run("writeFile", { path: "../outside/traversal.txt", content: "x" });
  const exists = existsSync(escaped);
  rmSync(escaped, { force: true });
  assert.equal(exists, false, "file landed outside the data dir");
  assert.ok("error" in res);
});

test("writeFile refuses a sibling dir that shares the data dir's name prefix", { todo: "startsWith(DATA_DIR) also matches <dataDir>-private/..." }, async () => {
  const path = join(sibling, "planted.txt");
  const res = await run("writeFile", { path, content: "x" });
  const exists = existsSync(path);
  rmSync(path, { force: true });
  assert.equal(exists, false, "file landed in the sibling dir");
  assert.ok("error" in res);
});

test("legacy tools don't expose patchFile without a workspace", () => {
  assert.equal("patchFile" in tools, false);
  assert.deepEqual(Object.keys(tools).sort(), ["addIdea", "listDirectory", "readFile", "writeFile"]);
});
