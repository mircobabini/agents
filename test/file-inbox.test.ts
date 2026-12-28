// File inbox upload naming (lib/file-inbox.ts): client filename sanitizing and collision-safe target paths.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as FileInboxModule from "../lib/file-inbox";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const { sanitizeFilename, resolveFileInboxTarget }: typeof FileInboxModule = await import("../lib/file-inbox" + ".ts");

const dir = mkdtempSync(join(tmpdir(), "file-inbox-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("sanitizeFilename keeps only the basename of client-supplied paths", () => {
  assert.equal(sanitizeFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFilename("/abs/path/report.pdf"), "report.pdf");
  assert.equal(sanitizeFilename("nested/dir/notes.txt"), "notes.txt");
  assert.equal(sanitizeFilename("C:\\Users\\acme\\plan.docx"), "C_Users_acme_plan.docx");
});

test("sanitizeFilename replaces unsafe characters and collapses whitespace", () => {
  assert.equal(sanitizeFilename("q3 report (final)!.pdf"), "q3 report _final_.pdf");
  assert.equal(sanitizeFilename("  spaced \t  out  .txt  "), "spaced _ out .txt");
  assert.equal(sanitizeFilename("naïve résumé.md"), "na_ve r_sum_.md");
  assert.equal(sanitizeFilename("a\r\nb\u0000c.txt"), "a_b_c.txt");
  assert.equal(sanitizeFilename("keep-these_chars.1.2.tar.gz"), "keep-these_chars.1.2.tar.gz");
});

test("sanitizeFilename never yields a hidden, empty, or dot-only name", () => {
  assert.equal(sanitizeFilename(".env"), "env");
  assert.equal(sanitizeFilename("...bashrc"), "bashrc");
  assert.equal(sanitizeFilename(".."), "file");
  assert.equal(sanitizeFilename("."), "file");
  assert.equal(sanitizeFilename(""), "file");
  assert.equal(sanitizeFilename("   "), "file");
  assert.equal(sanitizeFilename(undefined as unknown as string), "file");
});

test("sanitizeFilename caps names at 200 characters", () => {
  const out = sanitizeFilename(`${"a".repeat(300)}.txt`);
  assert.equal(out.length, 200);
  assert.equal(out, "a".repeat(200));
});

test("resolveFileInboxTarget returns the name as-is when it is free", () => {
  assert.deepEqual(resolveFileInboxTarget(dir, "fresh.txt"), { path: join(dir, "fresh.txt"), name: "fresh.txt" });
});

test("resolveFileInboxTarget numbers collisions before the extension", () => {
  writeFileSync(join(dir, "report.pdf"), "1");
  assert.equal(resolveFileInboxTarget(dir, "report.pdf").name, "report (2).pdf");
  writeFileSync(join(dir, "report (2).pdf"), "2");
  const third = resolveFileInboxTarget(dir, "report.pdf");
  assert.deepEqual(third, { path: join(dir, "report (3).pdf"), name: "report (3).pdf" });
});

test("resolveFileInboxTarget numbers extensionless and multi-dot names on the last dot", () => {
  writeFileSync(join(dir, "README"), "x");
  writeFileSync(join(dir, "backup.tar.gz"), "x");
  assert.equal(resolveFileInboxTarget(dir, "README").name, "README (2)");
  assert.equal(resolveFileInboxTarget(dir, "backup.tar.gz").name, "backup.tar (2).gz");
});

test("resolveFileInboxTarget throws when an unsanitized name would escape the directory", () => {
  assert.throws(() => resolveFileInboxTarget(dir, "../outside.txt"), /escapes the file inbox directory/);
  assert.throws(() => resolveFileInboxTarget(dir, "/etc/passwd"), /escapes the file inbox directory/);
});
