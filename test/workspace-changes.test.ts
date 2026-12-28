// The workspace pane's "Changed" view (lib/workspace-changes.ts): git status in a repo, this chat's writes elsewhere.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ChangesModule from "../lib/workspace-changes";
import type * as WorkspacesModule from "../lib/workspaces";
import type * as VersionsModule from "../lib/workspace-file-versions";
import type * as DbModule from "../lib/db";

const tmp = mkdtempSync(join(tmpdir(), "ws-changes-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR);
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { parsePorcelain, gitStatusOf, listWorkspaceChanges }: typeof ChangesModule = await import("../lib/workspace-changes" + ".ts");
const { createLinkedWorkspace }: typeof WorkspacesModule = await import("../lib/workspaces" + ".ts");
const { recordWorkspaceFileVersion }: typeof VersionsModule = await import("../lib/workspace-file-versions" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");

after(() => rmSync(tmp, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });

test("porcelain codes map to one status each", () => {
  assert.equal(gitStatusOf("??"), "added");
  assert.equal(gitStatusOf("A "), "added");
  assert.equal(gitStatusOf(" M"), "modified");
  assert.equal(gitStatusOf("MM"), "modified");
  assert.equal(gitStatusOf(" D"), "deleted");
  assert.equal(gitStatusOf("R "), "renamed");
  assert.equal(gitStatusOf("AD"), "deleted", "staged add then removed isn't on disk");
});

test("porcelain parsing keeps rename origins and scopes to the workspace prefix", () => {
  const out = " M app/a.ts\0?? app/new.md\0R  app/b.ts\0app/old-b.ts\0 M other/x.ts\0";
  assert.deepEqual(parsePorcelain(out, "app/"), [
    { path: "a.ts", status: "modified" },
    { path: "new.md", status: "added" },
    { path: "b.ts", status: "renamed", from: "old-b.ts" },
  ]);
  assert.equal(parsePorcelain(out, "").length, 4);
  // Moved out of the workspace reads as deleted; moved in reads as added.
  assert.deepEqual(parsePorcelain("R  other/gone.ts\0app/gone.ts\0R  app/in.ts\0other/in.ts\0", "app/"), [
    { path: "gone.ts", status: "deleted" },
    { path: "in.ts", status: "added" },
  ]);
});

test("a workspace inside a gitignored folder of a parent repo uses chat mode", async () => {
  const parent = join(tmp, "parent");
  mkdirSync(join(parent, ".data", "ws1"), { recursive: true });
  git(tmp, "init", "-q", parent);
  writeFileSync(join(parent, ".gitignore"), ".data/\n");
  const ws = createLinkedWorkspace({ name: "Acme managed", rootPath: join(parent, ".data", "ws1") });
  const changes = await listWorkspaceChanges(ws, "thread-y", { artifactsOnly: false });
  assert.equal(changes.mode, "chat");
});

test("a git workspace lists its uncommitted changes", async () => {
  const repo = join(tmp, "repo");
  mkdirSync(join(repo, "artifacts"), { recursive: true });
  git(tmp, "init", "-q", repo);
  git(repo, "config", "user.email", "botley@example.com");
  git(repo, "config", "user.name", "Botley");
  writeFileSync(join(repo, "keep.md"), "one\n");
  writeFileSync(join(repo, "gone.md"), "bye\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  writeFileSync(join(repo, "keep.md"), "two\n");
  unlinkSync(join(repo, "gone.md"));
  writeFileSync(join(repo, "artifacts", "report.md"), "# Report\n");

  const ws = createLinkedWorkspace({ name: "Acme repo", rootPath: repo });
  const all = await listWorkspaceChanges(ws, "thread-x", { artifactsOnly: false });
  assert.equal(all.mode, "git");
  assert.deepEqual(all.files.map((f) => `${f.status}:${f.path}`).sort(), ["added:artifacts/report.md", "deleted:gone.md", "modified:keep.md"]);
  const limited = await listWorkspaceChanges(ws, "thread-x", { artifactsOnly: true });
  assert.deepEqual(limited.files.map((f) => f.path), ["artifacts/report.md"], "non-admins only see artifacts/");
});

test("a non-git workspace lists what this chat wrote", async () => {
  const dir = join(tmp, "plain");
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  const ws = createLinkedWorkspace({ name: "Acme notes", rootPath: dir });
  const db = getDb();
  // Another chat wrote shared.md first; this chat edits it and creates two more files.
  writeFileSync(join(dir, "shared.md"), "v2");
  recordWorkspaceFileVersion(db, ws.id, "shared.md", "v1", { source: "agent", threadId: "other" });
  recordWorkspaceFileVersion(db, ws.id, "shared.md", "v2", { source: "agent", threadId: "mine" });
  writeFileSync(join(dir, "artifacts", "draft.md"), "draft");
  recordWorkspaceFileVersion(db, ws.id, "artifacts/draft.md", "draft", { source: "agent", threadId: "mine" });
  recordWorkspaceFileVersion(db, ws.id, "scratch.md", "temp", { source: "agent", threadId: "mine" });

  const changes = await listWorkspaceChanges(ws, "mine", { artifactsOnly: false });
  assert.equal(changes.mode, "chat");
  assert.deepEqual(changes.files.map((f) => `${f.status}:${f.path}`).sort(), ["added:artifacts/draft.md", "deleted:scratch.md", "modified:shared.md"]);
  assert.deepEqual((await listWorkspaceChanges(ws, "someone-else", { artifactsOnly: false })).files, []);
});
