import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as DbModule from "../lib/db";
import type * as WorkspacesModule from "../lib/workspaces";
import type * as EditsModule from "../lib/sessions/edited-files";
import type * as SmartTreeModule from "../lib/smart-files-tree";
import type * as SmartFilesModule from "../lib/smart-files";

const tmp = mkdtempSync(join(tmpdir(), "smart-files-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-smart-files-0123456789";
process.env.STRANGER_AGENTS_FEATURES = "sessions,workspace.views,artifacts.published_links";
process.env.AGY_SESSIONS_DIR = join(tmp, "agy");
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude");
mkdirSync(process.env.AGY_SESSIONS_DIR, { recursive: true });
mkdirSync(process.env.CLAUDE_PROJECTS_DIR, { recursive: true });

register("../scripts/test-ts-loader.mjs", import.meta.url);

const { getDb, createThread, createPublishedArtifact }: typeof DbModule = await import("../lib/db" + ".ts");
const { editsInLine, readsInLine, sessionActivityFiles, _resetEditedFilesCache }: typeof EditsModule = await import("../lib/sessions/edited-files" + ".ts");
const {
  buildSmartTree,
  compressSmartDir,
  filterDiskEntries,
  extractMentionedArtifactCodes,
  hasDotSegment,
  workspaceFileDownloadUrl,
}: typeof SmartTreeModule = await import("../lib/smart-files-tree" + ".ts");
const { getThreadSmartFiles, _resetSmartFilesCache }: typeof SmartFilesModule = await import("../lib/smart-files" + ".ts");

after(() => {
  _resetEditedFilesCache();
  _resetSmartFilesCache();
  rmSync(tmp, { recursive: true, force: true });
});

test("editsInLine & readsInLine cover Antigravity, Claude Code, pi, and Codex", () => {
  // Antigravity PLANNER_RESPONSE with double-encoded JSON string Path args
  const agyRec = {
    type: "PLANNER_RESPONSE",
    created_at: "2026-12-07T19:00:00Z",
    tool_calls: [
      { name: "read_file", args: { Path: "\"/ws/docs/readme.md\"" } },
      { name: "edit_file", args: { Path: "\"/ws/src/app.tsx\"" } },
      { name: "write_file", args: { Path: "\"/ws/src/new.ts\"" } },
      { name: "run_command", args: { CommandLine: "\"ls\"" } },
    ],
  };
  assert.deepEqual(editsInLine(agyRec), ["/ws/src/app.tsx", "/ws/src/new.ts"]);
  assert.deepEqual(readsInLine(agyRec), ["/ws/docs/readme.md"]);

  // Claude Code
  const claudeRec = {
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", name: "Edit", input: { file_path: "/ws/a.ts" } },
        { type: "tool_use", name: "Write", input: { file_path: "/ws/b.ts" } },
        { type: "tool_use", name: "Read", input: { file_path: "/ws/c.ts" } },
      ],
    },
  };
  assert.deepEqual(editsInLine(claudeRec), ["/ws/a.ts", "/ws/b.ts"]);
  assert.deepEqual(readsInLine(claudeRec), ["/ws/c.ts"]);

  // pi
  const piRec = {
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", name: "edit", arguments: { path: "pi-edit.ts" } },
        { type: "toolCall", name: "read", arguments: { path: "pi-read.ts" } },
      ],
    },
  };
  assert.deepEqual(editsInLine(piRec), ["pi-edit.ts"]);
  assert.deepEqual(readsInLine(piRec), ["pi-read.ts"]);

  // Codex FileChange
  const codexRec = {
    type: "event_msg",
    payload: { type: "item_completed", item: { type: "FileChange", changes: { "/ws/cx.ts": {} } } },
  };
  assert.deepEqual(editsInLine(codexRec), ["/ws/cx.ts"]);
});

test("buildSmartTree prunes, deduplicates edits over reads, and sorts dirs first", () => {
  const edited = [
    { path: "repos/strangerstudios/agents/components/file-tree.tsx", status: "modified" as const, at: 200 },
    { path: "notes/plan.md", status: "added" as const, at: 300 },
  ];
  const referenced = [
    { path: "repos/strangerstudios/agents/components/file-tree.tsx", status: "read" as const, at: 100 },
    { path: "notes/ref.md", status: "read" as const, at: 150 },
  ];

  const withoutReads = buildSmartTree(edited, referenced, false);
  assert.deepEqual(withoutReads.children.map((c) => c.name), ["notes", "repos"]);
  assert.deepEqual(withoutReads.children[0].children.map((c) => c.name), ["plan.md"]);

  const withReads = buildSmartTree(edited, referenced, true);
  assert.deepEqual(withReads.children[0].children.map((c) => `${c.name}:${c.status}`), ["plan.md:added", "ref.md:read"]);
  // Edit beats read for duplicate path
  const agentsDir = withReads.children[1].children[0].children[0];
  assert.equal(agentsDir.children[0].children[0].status, "modified");
});

test("compressSmartDir collapses single-child directory chains and stops at expandedAllDirs", () => {
  const tree = buildSmartTree(
    [{ path: "repos/strangerstudios/agents/file.ts", status: "modified", at: 10 }],
    [],
    false,
  );
  const reposNode = tree.children[0];
  const compressed = compressSmartDir(reposNode, new Set());
  assert.equal(compressed.label, "repos / strangerstudios / agents");
  assert.equal(compressed.node.path, "repos/strangerstudios/agents");

  const stopped = compressSmartDir(reposNode, new Set(["repos/strangerstudios"]));
  assert.equal(stopped.label, "repos / strangerstudios");
  assert.equal(stopped.node.path, "repos/strangerstudios");
});

test("filterDiskEntries hides dotfiles by default and filters by substring", () => {
  const entries = [
    { name: ".claude", type: "directory" },
    { name: ".env", type: "file" },
    { name: "repos", type: "directory" },
    { name: "AGENTS.md", type: "file" },
  ];
  assert.deepEqual(filterDiskEntries(entries, { hideDotfiles: true }).map((e) => e.name), ["repos", "AGENTS.md"]);
  assert.deepEqual(filterDiskEntries(entries, { hideDotfiles: false }).map((e) => e.name), [".claude", ".env", "repos", "AGENTS.md"]);
  assert.deepEqual(filterDiskEntries(entries, { hideDotfiles: true, query: "agent" }).map((e) => e.name), ["AGENTS.md"]);
});

test("extractMentionedArtifactCodes extracts unique short codes from URLs", () => {
  const text = "See https://agents.example.com/artifacts/npagd3zj and /artifacts/k9x2m4qp/index.html?x=1 and /artifacts/npagd3zj";
  assert.deepEqual(extractMentionedArtifactCodes(text), ["npagd3zj", "k9x2m4qp"]);
  assert.equal(hasDotSegment(".claude/settings.json"), true);
  assert.equal(hasDotSegment("repos/agents/.env"), true);
  assert.equal(hasDotSegment("repos/agents/src/index.ts"), false);
});

test("workspaceFileDownloadUrl builds encoded raw download URLs", () => {
  assert.equal(
    workspaceFileDownloadUrl("ws 1/2", "notes/my file & spec.md"),
    "/api/workspaces/ws%201%2F2/files?path=notes%2Fmy%20file%20%26%20spec.md&raw=1&download=1",
  );
});

test("getThreadSmartFiles integrates agy logs, linked artifacts, and enforces private visibility", async (t) => {
  const wsRoot = join(tmp, "ws");
  mkdirSync(join(wsRoot, "repos/strangerstudios/agents/src"), { recursive: true });
  mkdirSync(join(wsRoot, "docs"), { recursive: true });
  writeFileSync(join(wsRoot, "repos/strangerstudios/agents/src/index.ts"), "export const x = 1;\n");
  writeFileSync(join(wsRoot, "repos/strangerstudios/agents/src/new-file.ts"), "export const y = 2;\n");
  writeFileSync(join(wsRoot, "docs/guide.md"), "# Guide\n");

  const agyDir = join(process.env.AGY_SESSIONS_DIR!, "11111111-1111-4111-8111-111111111111", ".system_generated", "logs");
  mkdirSync(agyDir, { recursive: true });
  const agyLog = join(agyDir, "transcript.jsonl");
  writeFileSync(
    agyLog,
    [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-07T19:10:00Z",
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify(join(wsRoot, "docs/guide.md")) } },
          { name: "edit_file", args: { Path: JSON.stringify(join(wsRoot, "repos/strangerstudios/agents/src/index.ts")) } },
          { name: "write_file", args: { Path: JSON.stringify(join(wsRoot, "repos/strangerstudios/agents/src/new-file.ts")) } },
        ],
      }),
    ].join("\n") + "\n",
  );

  const act = await sessionActivityFiles({ source: "agy", path: agyLog, server: null });
  assert.equal(act.edits.length, 2);
  assert.equal(act.reads.length, 1);

  const db = getDb();
  db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (1, 'admin@example.com', 'Admin', 'admin', 'team')").run();
  db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (2, 'member@example.com', 'Member', 'member', 'team')").run();
  db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, meta, created_by) VALUES ('ws-smart', 'Smart', 'linked', ?, 'ready', '{}', 1)").run(wsRoot);
  createThread({ id: "t-smart", userId: 2, workspaceId: "ws-smart" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, herdr_server, transcript_source, transcript_path) VALUES ('t-smart', '', 'agy', ?, NULL, 'agy', ?)").run(wsRoot, agyLog);

  const pubArt = createPublishedArtifact({ title: "Public Bundle", visibility: "public", createdBy: 1, rootPath: "index.html", fileCount: 1, totalBytes: 10 });
  const privArt = createPublishedArtifact({ title: "Admin Secret", visibility: "private", createdBy: 1, rootPath: "index.html", fileCount: 1, totalBytes: 10 });
  const linkedArt = createPublishedArtifact({ title: "Linked Bundle", visibility: "private", createdBy: 2, rootPath: "index.html", fileCount: 2, totalBytes: 20 });
  db.prepare("INSERT INTO thread_published_links (thread_id, short_code, linked_by) VALUES ('t-smart', ?, 2)").run(linkedArt.short_code);
  db.prepare("INSERT INTO messages (id, thread_id, role, parts) VALUES ('m1', 't-smart', 'assistant', ?)").run(
    `Check /artifacts/${pubArt.short_code} and /artifacts/${privArt.short_code}`,
  );

  const ws = db.prepare("SELECT * FROM workspaces WHERE id = 'ws-smart'").get() as WorkspacesModule.DbWorkspace;
  const memberView = await getThreadSmartFiles(ws, "t-smart", { canLinkPublished: true, isAdmin: false, userId: 2 });
  assert.deepEqual(
    memberView.edited.map((e) => `${e.path}:${e.status}`).sort(),
    ["repos/strangerstudios/agents/src/index.ts:modified", "repos/strangerstudios/agents/src/new-file.ts:added"],
  );
  assert.deepEqual(memberView.referenced.map((r) => r.path), ["docs/guide.md"]);
  assert.deepEqual(memberView.published.map((p) => `${p.shortCode}:${p.source}`), [`${linkedArt.short_code}:linked`, `${pubArt.short_code}:mentioned`]);

  const adminView = await getThreadSmartFiles(ws, "t-smart", { canLinkPublished: true, isAdmin: true, userId: 1 });
  assert.deepEqual(adminView.published.map((p) => p.shortCode), [linkedArt.short_code, pubArt.short_code, privArt.short_code]);

  // MAX_PUBLISHED cap (50) and error propagation
  createThread({ id: "t-cap", userId: 1, workspaceId: "ws-smart" });
  const capCodes: string[] = [];
  for (let i = 0; i < 55; i++) {
    const a = createPublishedArtifact({ title: `Cap ${i}`, visibility: "public", createdBy: 1, rootPath: "index.html", fileCount: 1, totalBytes: 1 });
    capCodes.push(`/artifacts/${a.short_code}`);
  }
  db.prepare("INSERT INTO messages (id, thread_id, role, parts) VALUES ('m-cap', 't-cap', 'assistant', ?)").run(capCodes.join(" "));
  const capView = await getThreadSmartFiles(ws, "t-cap", { canLinkPublished: true, isAdmin: true, userId: 1 });
  assert.equal(capView.published.length, 50);

  _resetSmartFilesCache();
  const mockPrepare = t.mock.method(db, "prepare", () => { throw new Error("db fail"); });
  try {
    await assert.rejects(() => getThreadSmartFiles(ws, "t-cap", { canLinkPublished: true, isAdmin: true, userId: 1 }), /db fail/);
  } finally {
    mockPrepare.mock.restore();
  }
  const recovered = await getThreadSmartFiles(ws, "t-cap", { canLinkPublished: true, isAdmin: true, userId: 1 });
  assert.equal(recovered.published.length, 50);
});
