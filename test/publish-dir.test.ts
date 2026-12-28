import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  atomicReplaceDir,
  collectPublishFiles,
  ensureWorkspacePublicationsSchema,
  envBytes,
  getWorkspacePublication,
  isSafeRelativePath,
  maxBundleBytes,
  maxMediaBundleBytes,
  maxMediaFileBytes,
  publishWorkspaceDir,
  readRegularInside,
  type PublishedRows,
} from "../lib/publish-dir.ts";

const MB = 1024 * 1024;

function harness() {
  const dataDir = mkdtempSync(join(tmpdir(), "publish-dir-"));
  const ws = join(dataDir, "workspaces", "ws-1");
  mkdirSync(join(ws, "artifacts", "review", "media"), { recursive: true });
  writeFileSync(join(ws, "artifacts", "review", "index.html"), "<h1>v1</h1>");
  writeFileSync(join(ws, "artifacts", "review", "media", "a.mp4"), Buffer.alloc(1000, 1));
  writeFileSync(join(ws, "secret.txt"), "outside the review dir");
  const db = new Database(join(dataDir, "agents.db"));
  ensureWorkspacePublicationsSchema(db);
  ensureWorkspacePublicationsSchema(db);
  const table = new Map<string, { short_code: string; visibility: string; title: string; created_by: number; file_count: number; total_bytes: number }>();
  let n = 0;
  const rows: PublishedRows = {
    get: (code) => table.get(code) ?? null,
    create: (d) => {
      const row = { short_code: `code${++n}`, visibility: d.visibility, title: d.title, created_by: d.createdBy, file_count: 0, total_bytes: 0 };
      table.set(row.short_code, row);
      return row;
    },
    update: (code, patch) => {
      const row = table.get(code)!;
      Object.assign(row, { title: patch.title ?? row.title, file_count: patch.fileCount, total_bytes: patch.totalBytes });
    },
    remove: (code) => void table.delete(code),
    bundleDir: (code) => join(dataDir, "published-artifacts", code),
  };
  const opts = { workspaceId: "ws-1", workspaceRoot: ws, dir: "artifacts/review", title: "Acme intro", createdBy: 1, threadId: "t1", maxBytes: 10 * MB, maxFileBytes: 5 * MB };
  return { dataDir, ws, db, table, rows, opts, cleanup: () => { db.close(); rmSync(dataDir, { recursive: true, force: true }); } };
}

test("publishWorkspaceDir creates a private bundle, then republishes to the same code", () => {
  const h = harness();
  try {
    const first = publishWorkspaceDir(h.db, h.rows, h.opts);
    assert.equal(first.created, true);
    assert.equal(first.url, `/artifacts/${first.shortCode}`);
    assert.equal(first.visibility, "private");
    assert.deepEqual(first.files, ["index.html", "media/a.mp4"]);
    const dir = h.rows.bundleDir(first.shortCode);
    assert.equal(readFileSync(join(dir, "index.html"), "utf8"), "<h1>v1</h1>");
    assert.equal(h.table.get(first.shortCode)!.file_count, 2);
    assert.equal(h.table.get(first.shortCode)!.total_bytes, 1000 + 11);
    assert.equal(getWorkspacePublication(h.db, "ws-1", "artifacts/review"), first.shortCode);

    writeFileSync(join(h.ws, "artifacts", "review", "index.html"), "<h1>v2</h1>");
    rmSync(join(h.ws, "artifacts", "review", "media", "a.mp4"));
    writeFileSync(join(h.ws, "artifacts", "review", "media", "b.mp4"), Buffer.alloc(10, 2));
    const second = publishWorkspaceDir(h.db, h.rows, { ...h.opts, dir: "./artifacts/review/" });
    assert.equal(second.shortCode, first.shortCode);
    assert.equal(second.created, false);
    assert.equal(readFileSync(join(dir, "index.html"), "utf8"), "<h1>v2</h1>");
    assert.equal(existsSync(join(dir, "media", "a.mp4")), false, "stale files are dropped");
    assert.equal(existsSync(join(dir, "media", "b.mp4")), true);
    assert.deepEqual(readdirSync(join(h.dataDir, "published-artifacts")), [first.shortCode], "no tmp/prev dirs left");
    assert.equal(h.table.size, 1);
  } finally {
    h.cleanup();
  }
});

test("publishWorkspaceDir makes a new bundle when the remembered one was deleted", () => {
  const h = harness();
  try {
    const first = publishWorkspaceDir(h.db, h.rows, h.opts);
    h.table.delete(first.shortCode);
    const again = publishWorkspaceDir(h.db, h.rows, h.opts);
    assert.notEqual(again.shortCode, first.shortCode);
    assert.equal(again.created, true);
    assert.equal(getWorkspacePublication(h.db, "ws-1", "artifacts/review"), again.shortCode);
  } finally {
    h.cleanup();
  }
});

test("caps are enforced before anything is replaced; a failed first publish leaves no row", () => {
  const h = harness();
  try {
    writeFileSync(join(h.ws, "artifacts", "review", "media", "big.mp4"), Buffer.alloc(3000, 1));
    assert.throws(() => publishWorkspaceDir(h.db, h.rows, { ...h.opts, maxFileBytes: 2000 }), /per-file cap/);
    assert.equal(h.table.size, 0);
    const ok = publishWorkspaceDir(h.db, h.rows, h.opts);
    writeFileSync(join(h.ws, "artifacts", "review", "index.html"), "<h1>too big</h1>");
    assert.throws(() => publishWorkspaceDir(h.db, h.rows, { ...h.opts, maxBytes: 2000 }), /bundle cap/);
    assert.equal(readFileSync(join(h.rows.bundleDir(ok.shortCode), "index.html"), "utf8"), "<h1>v1</h1>", "live bundle untouched");
    assert.equal(h.table.size, 1);
  } finally {
    h.cleanup();
  }
});

test("folders must stay inside the workspace; symlinks and junk are skipped; index.html is required", () => {
  const h = harness();
  try {
    assert.throws(() => publishWorkspaceDir(h.db, h.rows, { ...h.opts, dir: "../ws-2" }), /invalid folder/);
    assert.throws(() => publishWorkspaceDir(h.db, h.rows, { ...h.opts, dir: "/etc" }), /invalid folder/);
    assert.throws(() => publishWorkspaceDir(h.db, h.rows, { ...h.opts, dir: "artifacts/missing" }), /does not exist/);
    symlinkSync(join(h.ws, "secret.txt"), join(h.ws, "artifacts", "review", "leak.txt"));
    symlinkSync(h.dataDir, join(h.ws, "artifacts", "escape"));
    writeFileSync(join(h.ws, "artifacts", "review", ".DS_Store"), "x");
    writeFileSync(join(h.ws, "artifacts", "review", "index.html.tmp"), "x");
    const files = collectPublishFiles(h.ws, "artifacts/review", { maxBytes: MB, maxFileBytes: MB }).map((f) => f.path);
    assert.deepEqual(files, ["index.html", "media/a.mp4"]);
    assert.throws(() => publishWorkspaceDir(h.db, h.rows, { ...h.opts, dir: "artifacts/escape" }), /outside the workspace/);
    rmSync(join(h.ws, "artifacts", "review", "index.html"));
    assert.throws(() => publishWorkspaceDir(h.db, h.rows, h.opts), /has no index.html/);
  } finally {
    h.cleanup();
  }
});

test("atomicReplaceDir validates paths and copies files from disk", () => {
  const h = harness();
  try {
    const dest = join(h.dataDir, "bundle");
    assert.throws(() => atomicReplaceDir(dest, [{ path: "../x", content: "x" }], MB), /Invalid bundle path/);
    const src = join(h.ws, "secret.txt");
    const out = atomicReplaceDir(dest, [{ path: "a/b.txt", sourcePath: src }, { path: "c.txt", content: "hi" }], MB);
    assert.deepEqual(out, { fileCount: 2, totalBytes: 22 + 2 });
    assert.equal(readFileSync(join(dest, "a", "b.txt"), "utf8"), "outside the review dir");
    assert.throws(() => atomicReplaceDir(dest, [{ path: "c.txt", content: "toolong" }], 3), /exceeds/);
    assert.equal(readFileSync(join(dest, "c.txt"), "utf8"), "hi");
    assert.equal(isSafeRelativePath("node_modules/x"), false);
  } finally {
    h.cleanup();
  }
});

test("bundle caps come from env with byte-size suffixes", () => {
  assert.equal(maxBundleBytes({}), 20 * MB);
  assert.equal(maxMediaBundleBytes({}), 250 * MB);
  assert.equal(maxMediaFileBytes({}), 95 * MB);
  assert.equal(maxBundleBytes({ PUBLISHED_ARTIFACT_MAX_BYTES: "50mb" }), 50 * MB);
  assert.equal(maxMediaBundleBytes({ PUBLISHED_MEDIA_MAX_BYTES: "1.5GB" }), 1.5 * 1024 * MB);
  assert.equal(envBytes("X", 7, { X: "123456" }), 123456);
  assert.equal(envBytes("X", 7, { X: "lots" }), 7);
  assert.equal(envBytes("X", 7, { X: "0" }), 7);
});

test("a source swapped for a symlink (file or parent dir) after collection is refused at copy time", () => {
  const h = harness();
  try {
    const root = join(h.ws, "artifacts", "review");
    const files = collectPublishFiles(h.ws, "artifacts/review", { maxBytes: 10 * MB, maxFileBytes: 10 * MB });
    // The file becomes a symlink to a host file between collection and copy.
    const target = join(root, "media", "a.mp4");
    rmSync(target);
    symlinkSync(join(h.ws, "secret.txt"), target);
    const out = join(h.dataDir, "bundle-a");
    assert.throws(() => atomicReplaceDir(out, files.map((f) => ({ path: f.path, sourcePath: f.sourcePath, sourceRoot: f.sourceRoot })), 10 * MB), /symlink/);
    assert.equal(existsSync(out), false);
    // The parent directory becomes a symlink to somewhere outside the published folder.
    rmSync(join(root, "media"), { recursive: true, force: true });
    mkdirSync(join(h.dataDir, "outside"));
    writeFileSync(join(h.dataDir, "outside", "a.mp4"), "host bytes");
    symlinkSync(join(h.dataDir, "outside"), join(root, "media"));
    assert.throws(() => atomicReplaceDir(out, files.map((f) => ({ path: f.path, sourcePath: f.sourcePath, sourceRoot: f.sourceRoot })), 10 * MB), /outside/);
    assert.equal(existsSync(out), false);
  } finally {
    h.cleanup();
  }
});

test("atomicReplaceDir puts the live directory back when the final rename fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "publish-rollback-"));
  try {
    const live = join(dir, "bundle");
    mkdirSync(live);
    writeFileSync(join(live, "index.html"), "live");
    let calls = 0;
    const rename = (from: string, to: string) => {
      calls++;
      if (calls === 2) throw new Error("EIO: rename failed");
      renameSync(from, to);
    };
    assert.throws(() => atomicReplaceDir(live, [{ path: "index.html", content: "new" }], MB, { rename }), /EIO/);
    assert.equal(readFileSync(join(live, "index.html"), "utf8"), "live", "the live bundle is back");
    assert.deepEqual(readdirSync(dir), ["bundle"], "no tmp or prev dirs left behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readRegularInside refuses symlinks out of the root, FIFOs, and oversize files; followInside allows links that stay inside", () => {
  const h = harness();
  try {
    writeFileSync(join(h.ws, "brief.json"), '{"title":"Acme"}');
    assert.equal(readRegularInside(h.ws, join(h.ws, "brief.json"), 1024).toString(), '{"title":"Acme"}');
    const host = join(h.dataDir, "agents.db");
    symlinkSync(host, join(h.ws, "evil.json"));
    assert.throws(() => readRegularInside(h.ws, join(h.ws, "evil.json"), 1 << 20), /symlink/);
    assert.throws(() => readRegularInside(h.ws, join(h.ws, "evil.json"), 1 << 20, { followInside: true }), /outside/);
    symlinkSync(join(h.ws, "brief.json"), join(h.ws, "alias.json"));
    assert.equal(readRegularInside(h.ws, join(h.ws, "alias.json"), 1024, { followInside: true }).toString(), '{"title":"Acme"}');
    execFileSync("mkfifo", [join(h.ws, "pipe.json")]);
    assert.throws(() => readRegularInside(h.ws, join(h.ws, "pipe.json"), 1024), /not a regular file/);
    assert.throws(() => readRegularInside(h.ws, join(h.ws, "brief.json"), 4), /cap 4/);
  } finally {
    h.cleanup();
  }
});
