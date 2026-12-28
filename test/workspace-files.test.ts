// Workspace file jail (resolve/read/write/raw) and workspace tool/skill/context policy filters in lib/workspaces.ts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ArtifactsModule from "../lib/artifacts";
import type * as WorkspacesModule from "../lib/workspaces";
import type { DbWorkspace, WorkspacePolicy } from "../lib/workspaces";

const base = mkdtempSync(join(tmpdir(), "workspace-files-"));
process.env.DATA_DIR = join(base, "data");
mkdirSync(process.env.DATA_DIR);
register("../scripts/test-ts-loader.mjs", import.meta.url);

const artifacts: typeof ArtifactsModule = await import("../lib/artifacts" + ".ts");
const ws: typeof WorkspacesModule = await import("../lib/workspaces" + ".ts");

after(() => rmSync(base, { recursive: true, force: true }));

let seq = 0;
function fixture() {
  const dir = join(base, `case-${++seq}`);
  const root = join(dir, "acme");
  const outside = join(dir, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "top secret");
  const workspace: DbWorkspace = {
    id: `ws-${seq}`,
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
  return { dir, root, outside, workspace };
}

test("resolveWorkspacePath keeps relative and leading-slash paths inside the root", () => {
  const { root, workspace } = fixture();
  assert.equal(ws.resolveWorkspacePath(workspace, "notes/a.md"), join(root, "notes/a.md"));
  assert.equal(ws.resolveWorkspacePath(workspace, "/notes/a.md"), join(root, "notes/a.md"));
  assert.equal(ws.resolveWorkspacePath(workspace, "///etc/passwd"), join(root, "etc/passwd"));
  assert.equal(ws.resolveWorkspacePath(workspace, ""), root);
  assert.equal(ws.resolveWorkspacePath(workspace, "a/../b.md"), join(root, "b.md"));
});

test("resolveWorkspacePath refuses dot-dot escapes, including into a sibling sharing the root's name prefix", () => {
  const { dir, workspace } = fixture();
  mkdirSync(join(dir, "acme-evil"));
  for (const rel of ["..", "../outside/secret.txt", "notes/../../outside/secret.txt", "../acme-evil/x.md", "../acme-evil"]) {
    assert.throws(() => ws.resolveWorkspacePath(workspace, rel), /escapes workspace/, rel);
  }
});

test("resolveWorkspacePath refuses symlinks that lead outside, for existing files and for new files under them", () => {
  const { root, outside, workspace } = fixture();
  symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
  symlinkSync(outside, join(root, "linkdir"));
  assert.throws(() => ws.resolveWorkspacePath(workspace, "link.txt"), /escapes workspace/);
  assert.throws(() => ws.resolveWorkspacePath(workspace, "linkdir/secret.txt"), /escapes workspace/);
  assert.throws(() => ws.resolveWorkspacePath(workspace, "linkdir/new/deep.md"), /escapes workspace/);
});

test("resolveWorkspacePath accepts a symlinked workspace root and symlinks that stay inside", () => {
  const { dir, root, workspace } = fixture();
  mkdirSync(join(root, "real"));
  writeFileSync(join(root, "real/a.md"), "inside");
  symlinkSync(join(root, "real"), join(root, "alias"));
  symlinkSync(root, join(dir, "root-link"));
  const viaLink = { ...workspace, root_path: join(dir, "root-link") };
  assert.doesNotThrow(() => ws.resolveWorkspacePath(workspace, "alias/a.md"));
  assert.doesNotThrow(() => ws.resolveWorkspacePath(viaLink, "real/a.md"));
  assert.equal(ws.readWorkspaceFile(viaLink, "alias/a.md").content, "inside");
});

test("readWorkspaceFile returns content, truncates past 1 MiB, and rejects directories and escapes", () => {
  const { root, workspace } = fixture();
  writeFileSync(join(root, "small.md"), "héllo ✓");
  assert.deepEqual(ws.readWorkspaceFile(workspace, "small.md"), { content: "héllo ✓", truncated: false });

  writeFileSync(join(root, "exact.txt"), "x".repeat(1024 * 1024));
  assert.equal(ws.readWorkspaceFile(workspace, "exact.txt").truncated, false);
  writeFileSync(join(root, "big.txt"), "y".repeat(1024 * 1024 + 10));
  const big = ws.readWorkspaceFile(workspace, "big.txt");
  assert.equal(big.truncated, true);
  assert.equal(big.content.length, 1024 * 1024);

  mkdirSync(join(root, "sub"));
  assert.throws(() => ws.readWorkspaceFile(workspace, "sub"), /Not a file/);
  assert.throws(() => ws.readWorkspaceFile(workspace, "missing.md"), /ENOENT/);
  assert.throws(() => ws.readWorkspaceFile(workspace, "../outside/secret.txt"), /escapes workspace/);
});

test("writeWorkspaceFile creates parent folders inside the root and refuses escapes without writing", () => {
  const { root, outside, workspace } = fixture();
  const written = ws.writeWorkspaceFile(workspace, "artifacts/deep/out.md", "v1");
  assert.equal(written, join(root, "artifacts/deep/out.md"));
  assert.equal(readFileSync(written, "utf-8"), "v1");

  symlinkSync(outside, join(root, "linkdir"));
  assert.throws(() => ws.writeWorkspaceFile(workspace, "../outside/new.md", "x"), /escapes workspace/);
  assert.throws(() => ws.writeWorkspaceFile(workspace, "linkdir/new.md", "x"), /escapes workspace/);
  assert.equal(existsSync(join(outside, "new.md")), false);
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf-8"), "top secret");
});

test(
  "writeWorkspaceFile refuses a dangling symlink whose target is outside the root",
  { todo: "resolveWorkspacePath only realpath-checks the nearest existing ancestor, and existsSync is false for a dangling link, so the write follows it out of the workspace" },
  () => {
    const { root, outside, workspace } = fixture();
    symlinkSync(join(outside, "planted.txt"), join(root, "dangling.txt"));
    assert.throws(() => ws.writeWorkspaceFile(workspace, "dangling.txt", "x"), /escapes workspace/);
    assert.equal(existsSync(join(outside, "planted.txt")), false);
  },
);

test("writeWorkspaceFile snapshots an out-of-band edit before overwriting it", () => {
  const { root, workspace } = fixture();
  ws.writeWorkspaceFile(workspace, "doc.md", "agent v1", { source: "agent", threadId: "t-acme" });
  writeFileSync(join(root, "doc.md"), "shell edit");
  ws.writeWorkspaceFile(workspace, "doc.md", "user v2", { source: "user" });
  const versions = ws.listWorkspaceFileVersionsFor(workspace, "/doc.md", { withContent: true });
  assert.deepEqual(
    versions.map((v) => [v.source, v.content]).sort(),
    [["agent", "agent v1"], ["external", "shell edit"], ["user", "user v2"]],
  );
  assert.ok(versions.every((v) => v.path === "doc.md"));
});

test("workspaceRawFileResponse sets type and an encoded filename, and 404s on directories", async () => {
  const { root, workspace } = fixture();
  writeFileSync(join(root, 'Say "hi"\r\nX: y.MP3'), "ID3");
  writeFileSync(join(root, "notes.bin"), "\x00\x01");
  mkdirSync(join(root, "sub"));

  const inline = ws.workspaceRawFileResponse(workspace, 'Say "hi"\r\nX: y.MP3', false);
  assert.equal(inline.headers.get("Content-Type"), "audio/mpeg");
  assert.equal(inline.headers.get("Content-Length"), "3");
  assert.equal(inline.headers.get("Content-Disposition"), 'inline; filename="Say%20%22hi%22%0D%0AX%3A%20y.MP3"');
  assert.equal(await inline.text(), "ID3");

  const download = ws.workspaceRawFileResponse(workspace, "notes.bin", true);
  assert.equal(download.headers.get("Content-Type"), "application/octet-stream");
  assert.equal(download.headers.get("Content-Disposition"), 'attachment; filename="notes.bin"');

  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes/readme.md"), "# Hello\nWorld\n");
  const mdDownload = ws.workspaceRawFileResponse(workspace, "notes/readme.md", true);
  assert.equal(mdDownload.status, 200);
  assert.equal(mdDownload.headers.get("Content-Disposition"), 'attachment; filename="readme.md"');
  assert.equal(await mdDownload.text(), "# Hello\nWorld\n");

  assert.equal(ws.workspaceRawFileResponse(workspace, "sub", false).status, 404);
  assert.throws(() => ws.workspaceRawFileResponse(workspace, "../outside/secret.txt", true), /escapes workspace/);
});

test("workspaceRawFileResponse serves all supported image types inline with sandbox and nosniff headers", async () => {
  const { root, workspace } = fixture();
  const cases: Array<[string, string]> = [
    ["shot.png", "image/png"],
    ["photo.jpg", "image/jpeg"],
    ["photo.jpeg", "image/jpeg"],
    ["anim.gif", "image/gif"],
    ["pic.webp", "image/webp"],
    ["icon.bmp", "image/bmp"],
    ["fav.ico", "image/x-icon"],
    ["hero.avif", "image/avif"],
    ["diagram.svg", "image/svg+xml"],
  ];

  for (const [name, mime] of cases) {
    const ext = name.split(".").pop()!;
    assert.equal(ws.RAW_CONTENT_TYPES[ext], mime);
    if (ext !== "svg") assert.equal(artifacts.isImagePath(name), true, `${name} should be treated as an image path`);
    writeFileSync(join(root, name), "IMG");
    const res = ws.workspaceRawFileResponse(workspace, name, false);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), mime);
    assert.equal(res.headers.get("Content-Disposition"), `inline; filename="${name}"`);
    assert.equal(res.headers.get("Content-Security-Policy"), "sandbox");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(await res.text(), "IMG");
  }
});

test("listWorkspaceFiles hides VCS and dependency folders and lists directories first", () => {
  const { root, workspace } = fixture();
  for (const d of [".git", "node_modules", ".next", "__pycache__", "src", "Assets"]) mkdirSync(join(root, d));
  writeFileSync(join(root, "b.md"), "bb");
  writeFileSync(join(root, "a.md"), "a");
  const listing = ws.listWorkspaceFiles(workspace).map((e) => [e.name, e.type, e.size]);
  assert.deepEqual(listing, [
    ["Assets", "directory", null],
    ["src", "directory", null],
    ["a.md", "file", 1],
    ["b.md", "file", 2],
  ]);
  assert.throws(() => ws.listWorkspaceFiles(workspace, ".."), /escapes workspace/);
});

const manifest = (frontmatter: Record<string, unknown>) =>
  ({ slug: "acme", source: { type: "data", path: "acme.md" }, frontmatter, body: "" }) as never;

test("manifest policy normalizes plugin toggles, list shorthand, and alias keys", () => {
  assert.equal(ws.resolveWorkspacePolicyFromManifest(manifest({ name: "acme" })), null);
  assert.deepEqual(
    ws.resolveWorkspacePolicyFromManifest(
      manifest({
        plugins: { github: true, music: false, feeds: null, trello: { tools: ["trelloCard"], enabled: true }, bogus: "yes" },
        tool_policy: { deny: ["shell"] },
        skills: ["write-lyrics"],
        context_policy: { allow: ["house-style"], deny: ["drafts"] },
      }),
    ),
    {
      plugins: { github: {}, music: { enabled: false }, feeds: { enabled: false }, trello: { enabled: true, tools: ["trelloCard"] } },
      tools: { deny: ["shell"] },
      skills: { allow: ["write-lyrics"] },
      context: { allow: ["house-style"], deny: ["drafts"] },
    },
  );
});

test("resolveWorkspacePolicy reads meta.policy for linked workspaces and tolerates bad meta", () => {
  const { workspace } = fixture();
  const policy = { tools: { deny: ["shell"] } };
  assert.equal(ws.resolveWorkspacePolicy(null), null);
  assert.deepEqual(ws.resolveWorkspacePolicy({ ...workspace, meta: JSON.stringify({ policy }) }), policy);
  assert.equal(ws.resolveWorkspacePolicy({ ...workspace, meta: "{not json" }), null);
  assert.equal(ws.resolveWorkspacePolicy({ ...workspace, meta: "" }), null);
});

test("tool policy: deny always wins, allow narrows, and plugin tool grants extend an allow list", () => {
  const tools = { readFile: 1, writeFile: 2, shell: 3, trelloCard: 4 };
  assert.equal(ws.filterToolsForWorkspacePolicy(tools, null), tools);
  assert.deepEqual(Object.keys(ws.filterToolsForWorkspacePolicy(tools, { tools: { deny: ["shell"] } })), ["readFile", "writeFile", "trelloCard"]);
  assert.deepEqual(Object.keys(ws.filterToolsForWorkspacePolicy(tools, { tools: { allow: ["readFile"] } })), ["readFile"]);

  const policy: WorkspacePolicy = {
    tools: { allow: ["readFile"], deny: ["shell"] },
    plugins: { trello: { tools: ["trelloCard", "shell"] } },
  };
  assert.deepEqual(Object.keys(ws.filterToolsForWorkspacePolicy(tools, policy)), ["readFile", "trelloCard"]);
});

test("skill policy mirrors tool policy, with plugin skill grants and deny precedence", () => {
  const skills = [{ id: "write-lyrics" }, { id: "deploy" }, { id: "triage" }];
  assert.equal(ws.filterSkillsForWorkspacePolicy(skills, undefined), skills);
  const policy: WorkspacePolicy = {
    skills: { allow: ["write-lyrics"], deny: ["deploy"] },
    plugins: { ops: { skills: ["triage", "deploy"] } },
  };
  assert.deepEqual(ws.filterSkillsForWorkspacePolicy(skills, policy).map((s) => s.id), ["write-lyrics", "triage"]);
});

test("context policy filters plugin prompt sections and drops anonymous sections once anything is restricted", () => {
  const sections = [
    "plain string section",
    { id: "house-style", content: "style" },
    { id: "drafts", content: "drafts" },
    { id: "board", plugin: "trello", content: "board" },
    { id: "songs", plugin: "music", content: "songs" },
  ];
  assert.deepEqual(ws.filterPromptSectionsForWorkspacePolicy(sections, null), ["plain string section", "style", "drafts", "board", "songs"]);
  assert.deepEqual(
    ws.filterPromptSectionsForWorkspacePolicy(sections, { context: { deny: ["drafts"] } }),
    ["plain string section", "style", "board", "songs"],
  );
  assert.deepEqual(
    ws.filterPromptSectionsForWorkspacePolicy(sections, { context: { allow: ["house-style", "board"] } }),
    ["style", "board"],
  );
  assert.deepEqual(
    ws.filterPromptSectionsForWorkspacePolicy(sections, { plugins: { trello: { context: ["other"] }, music: { enabled: false } } }),
    ["style", "drafts"],
  );
});

test("workspacePluginAllows: unlisted plugins pass only when no plugin policy exists", () => {
  assert.equal(ws.workspacePluginAllows(null, "github", "tools", "openPr"), true);
  assert.equal(ws.workspacePluginAllows({ tools: { deny: ["x"] } }, "github", "tools", "openPr"), true);
  const policy: WorkspacePolicy = { plugins: { trello: { tools: ["trelloCard"] }, music: { enabled: false }, feeds: {} } };
  assert.equal(ws.workspacePluginAllows(policy, "github", "tools", "openPr"), false);
  assert.equal(ws.workspacePluginAllows(policy, "music", "skills", "write-lyrics"), false);
  assert.equal(ws.workspacePluginAllows(policy, "trello", "tools", "trelloCard"), true);
  assert.equal(ws.workspacePluginAllows(policy, "trello", "tools", "trelloArchive"), false);
  assert.equal(ws.workspacePluginAllows(policy, "trello", "skills", "anything"), true);
  assert.equal(ws.workspacePluginAllows(policy, "feeds", "context", "digest"), true);
});
