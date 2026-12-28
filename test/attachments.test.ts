// Upload filename checks used by the thread attachments route (lib/attachments.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as AttachmentsModule from "../lib/attachments";

const dataDir = mkdtempSync(join(tmpdir(), "attachments-"));
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { UPLOADS_DIR, getExtension, isBlocked, isImage }: typeof AttachmentsModule = await import(
  "../lib/attachments" + ".ts"
);

after(() => rmSync(dataDir, { recursive: true, force: true }));

test("uploads default to agents-uploads under DATA_DIR on a fresh install", () => {
  assert.equal(UPLOADS_DIR, join(dataDir, "agents-uploads"));
});

test("getExtension returns the lower-cased text after the last dot", () => {
  assert.equal(getExtension("report.PDF"), "pdf");
  assert.equal(getExtension("archive.tar.gz"), "gz");
  assert.equal(getExtension(".env"), "env");
  assert.equal(getExtension("notes.Ünïcode"), "ünïcode");
});

test("getExtension is empty for names without a dot or ending in one", () => {
  assert.equal(getExtension("README"), "");
  assert.equal(getExtension(""), "");
  assert.equal(getExtension("trailing."), "");
});

test("getExtension never returns a dot, so a stored `<id>.<ext>` name cannot climb directories", () => {
  for (const name of ["a./../../../pwned", "x.../..", "../../etc/passwd", "ok.png/../../x"]) {
    const ext = getExtension(name);
    assert.ok(!ext.includes("."), `${name} -> ${ext}`);
    assert.ok(join("/uploads/thread", `id.${ext}`).startsWith("/uploads/thread/"), name);
  }
});

test("isBlocked rejects executables, scripts and archives regardless of case", () => {
  for (const name of [
    "setup.exe", "SETUP.EXE", "run.bat", "deploy.sh", "tool.PS1", "lib.dll",
    "bundle.js", "types.ts", "app.mjs", "script.py", "backup.zip", "backup.tar.gz",
    "image.iso", "pkg.deb", "Main.jar",
  ]) {
    assert.equal(isBlocked(name), true, name);
  }
});

test("isBlocked judges only the final extension", () => {
  assert.equal(isBlocked("invoice.pdf.exe"), true);
  assert.equal(isBlocked("payload.exe.pdf"), false);
});

test("isBlocked allows documents, images, data files and extensionless names", () => {
  for (const name of ["brief.pdf", "photo.JPG", "data.csv", "notes.md", "sheet.xlsx", "README", "chart.svg"]) {
    assert.equal(isBlocked(name), false, name);
  }
});

test("isImage accepts previewable image MIME types only", () => {
  for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "image/bmp"]) {
    assert.equal(isImage(mime), true, mime);
  }
  for (const mime of ["image/PNG", "image/tiff", "application/pdf", "text/html", ""]) {
    assert.equal(isImage(mime), false, mime);
  }
});
