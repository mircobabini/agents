import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  WS_FILE_VERSION_MAX_BYTES,
  WS_FILE_VERSION_MAX_PER_FILE,
  backfillWorkspaceFileVersions,
  deleteWorkspaceFileVersions,
  ensureWorkspaceFileVersionsSchema,
  extractFileWritesFromParts,
  extractUserEditsFromParts,
  getWorkspaceFileVersion,
  listWorkspaceFileVersions,
  normalizeVersionPath,
  recordWorkspaceFileVersion,
  versionableTextFromBuffer,
} from "../lib/workspace-file-versions.ts";
import { carryWorkspaceVersions, mapWorkspaceVersions } from "../lib/workspace-artifact-versions.ts";

function freshDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, workspace_id TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, parts TEXT NOT NULL, created_at TEXT);
  `);
  ensureWorkspaceFileVersionsSchema(db);
  return db;
}

const WS = "ws1";
const PATH = "artifacts/song-lyrics.txt";

test("normalizeVersionPath canonicalizes and refuses escapes", () => {
  assert.equal(normalizeVersionPath("./artifacts//a.txt"), "artifacts/a.txt");
  assert.equal(normalizeVersionPath("/artifacts/a.txt"), "artifacts/a.txt");
  assert.equal(normalizeVersionPath("artifacts/x/../a.txt"), "artifacts/a.txt");
  assert.equal(normalizeVersionPath("../outside.txt"), null);
  assert.equal(normalizeVersionPath(""), null);
});

test("record dedupes identical consecutive content and labels versions", () => {
  const db = freshDb();
  assert.ok(recordWorkspaceFileVersion(db, WS, PATH, "original", { source: "external" }));
  assert.ok(recordWorkspaceFileVersion(db, WS, PATH, "draft 1", { source: "agent", threadId: "t1" }));
  assert.equal(recordWorkspaceFileVersion(db, WS, PATH, "draft 1", { source: "agent" }), null);
  assert.ok(recordWorkspaceFileVersion(db, WS, `./${PATH}`, "my tweak", { source: "user" }));
  assert.ok(recordWorkspaceFileVersion(db, WS, PATH, "my tweak 2", { source: "user" }));
  assert.ok(recordWorkspaceFileVersion(db, WS, PATH, "shell edit", { source: "external" }));
  assert.ok(recordWorkspaceFileVersion(db, WS, PATH, "draft 2", { source: "agent" }));

  const versions = listWorkspaceFileVersions(db, WS, PATH);
  assert.deepEqual(versions.map((v) => v.label), ["Original", "v1", "Your edit", "Your edit", "Outside edit", "v2"]);
  assert.equal(versions[0].content, undefined);
  assert.equal(versions[1].threadId, "t1");

  const withContent = listWorkspaceFileVersions(db, WS, PATH, { withContent: true });
  assert.deepEqual(withContent.map((v) => v.content), ["original", "draft 1", "my tweak", "my tweak 2", "shell edit", "draft 2"]);
  assert.equal(getWorkspaceFileVersion(db, WS, PATH, withContent[1].id)?.content, "draft 1");
  assert.equal(getWorkspaceFileVersion(db, "other-ws", PATH, withContent[1].id), null);
});

test("record skips binary and oversized content", () => {
  const db = freshDb();
  assert.equal(recordWorkspaceFileVersion(db, WS, PATH, "a\0b", { source: "agent" }), null);
  assert.equal(recordWorkspaceFileVersion(db, WS, PATH, "x".repeat(WS_FILE_VERSION_MAX_BYTES + 1), { source: "agent" }), null);
  assert.equal(versionableTextFromBuffer(Buffer.from([0x49, 0x44, 0x33, 0x00])), null);
  assert.equal(versionableTextFromBuffer(Buffer.from("verse\n")), "verse\n");
  assert.equal(listWorkspaceFileVersions(db, WS, PATH).length, 0);
});

test("history is capped per file, keeping the newest", () => {
  const db = freshDb();
  for (let i = 0; i < WS_FILE_VERSION_MAX_PER_FILE + 5; i++) {
    recordWorkspaceFileVersion(db, WS, PATH, `rev ${i}`, { source: "agent" });
  }
  recordWorkspaceFileVersion(db, WS, "artifacts/other.txt", "untouched", { source: "agent" });
  const versions = listWorkspaceFileVersions(db, WS, PATH, { withContent: true });
  assert.equal(versions.length, WS_FILE_VERSION_MAX_PER_FILE);
  assert.equal(versions[0].content, "rev 5");
  assert.equal(versions.at(-1)?.content, `rev ${WS_FILE_VERSION_MAX_PER_FILE + 4}`);
  assert.equal(listWorkspaceFileVersions(db, WS, "artifacts/other.txt").length, 1);
});

test("extractFileWritesFromParts keeps complete disk writes only", () => {
  const writes = extractFileWritesFromParts([
    { type: "text", text: "hi" },
    { type: "tool-writeFile", toolCallId: "c1", output: { action: "file_write", path: PATH, content: "v1 chorus" } },
    { type: "tool-patchFile", toolCallId: "c2", output: { action: "file_patch", path: PATH, content: "same", contentChanged: false } },
    { type: "tool-writeFile", toolCallId: "c3", output: { action: "file_write", path: "doc.md", content: "virtual", artifactId: "abc" } },
    { type: "tool-writeFile", toolCallId: "c4", output: { error: "Error writing file: EACCES" } },
    { type: "tool-updateArtifact", toolCallId: "c5", output: { action: "artifact_update", path: "a.md", content: "clipped", contentChars: 9000 } },
    { type: "tool-patchFile", toolCallId: "c6", output: { action: "file_patch", path: PATH, content: "v2 chorus", contentChanged: true } },
  ]);
  assert.deepEqual(writes, [
    { path: PATH, content: "v1 chorus", toolCallId: "c1" },
    { path: PATH, content: "v2 chorus", toolCallId: "c6" },
  ]);
});

test("extractUserEditsFromParts recovers editor saves from context messages", () => {
  const edits = extractUserEditsFromParts([
    { type: "text", text: `[Context: User edited workspace file "${PATH}". Updated content below]\n\nmy chorus` },
    { type: "text", text: "just chatting" },
  ]);
  assert.deepEqual(edits, [{ path: PATH, content: "my chorus", toolCallId: null }]);
});

test("backfill replays a workspace's chat history once, in order", () => {
  const db = freshDb();
  db.prepare("INSERT INTO threads (id, workspace_id) VALUES (?, ?)").run("t1", WS);
  db.prepare("INSERT INTO threads (id, workspace_id) VALUES (?, ?)").run("t2", "other-ws");
  const insert = db.prepare("INSERT INTO messages (id, thread_id, role, parts, created_at) VALUES (?, ?, ?, ?, ?)");
  const write = (content: string, action = "file_write") =>
    JSON.stringify([{ type: `tool-x`, toolCallId: content, output: { action, path: PATH, content } }]);
  insert.run("m1", "t1", "assistant", write("old chorus"), "2026-01-01 10:00:00");
  insert.run("m2", "t1", "user", JSON.stringify([{ type: "text", text: `[Context: User edited workspace file "${PATH}". Updated content below]\n\nuser chorus` }]), "2026-01-01 10:05:00");
  insert.run("m3", "t1", "assistant", write("new chorus", "file_patch"), "2026-01-01 10:10:00");
  insert.run("m4", "t2", "assistant", write("someone else's"), "2026-01-01 10:20:00");

  assert.equal(backfillWorkspaceFileVersions(db, WS), 3);
  assert.equal(backfillWorkspaceFileVersions(db, WS), 0);
  const versions = listWorkspaceFileVersions(db, WS, PATH, { withContent: true });
  assert.deepEqual(versions.map((v) => [v.label, v.content]), [["v1", "old chorus"], ["Your edit", "user chorus"], ["v2", "new chorus"]]);
  assert.equal(versions[0].createdAt, "2026-01-01T10:00:00.000Z");
  assert.equal(versions[0].messageId, "m1");

  deleteWorkspaceFileVersions(db, WS);
  assert.equal(listWorkspaceFileVersions(db, WS, PATH).length, 0);
});

test("mapWorkspaceVersions always ends on the current content", () => {
  const history = [
    { content: "a", createdAt: "t0", label: "v1", source: "agent" as const },
    { content: "b", createdAt: "t1", label: "Your edit", source: "user" as const },
  ];
  assert.deepEqual(mapWorkspaceVersions(history, "b", "t2").map((v) => v.label), ["v1", "Your edit"]);
  assert.deepEqual(mapWorkspaceVersions(history, "c", "t2").map((v) => [v.label, v.content]), [["v1", "a"], ["Your edit", "b"], ["current", "c"]]);
  assert.deepEqual(mapWorkspaceVersions([], "only", "t0").map((v) => v.label), ["current"]);
});

test("carryWorkspaceVersions keeps loaded history across a polled rebuild", () => {
  const base = { id: "wsfile:a", threadId: "t", path: "a", title: "a", contentType: "code", primary: false, createdAt: "t0" };
  const prev = {
    ...base, content: "b", updatedAt: "t1",
    versions: [{ content: "a", createdAt: "t0", label: "v1" }, { content: "b", createdAt: "t1", label: "v2" }],
  };
  const next = { ...base, content: "c", updatedAt: "t2", versions: [{ content: "c", createdAt: "t2", label: "current" }] };
  assert.deepEqual(carryWorkspaceVersions(prev, next).versions.map((v) => v.content), ["a", "b", "c"]);
  assert.equal(carryWorkspaceVersions(undefined, next), next);
});
