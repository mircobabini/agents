import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkPdftotext } from "../src/runtime/document-extract.js";

// Stub pdftotext: echoes stdin padded with whitespace, or fails when the input says FAIL.
const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "doc-extract-"));
const stubBin = path.join(binDir, "pdftotext-stub");
fs.writeFileSync(stubBin, `#!/usr/bin/env node
let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  if (input.includes("FAIL")) { process.stderr.write("Syntax Error"); process.exit(2); }
  process.stdout.write("\\n  extracted:" + process.argv.slice(2).join(",") + ":" + input + "  \\n");
});
`);
fs.chmodSync(stubBin, 0o755);
test.after(() => fs.rmSync(binDir, { recursive: true, force: true }));

// PDFTOTEXT_BIN is read at import time, so each binary gets its own module instance.
async function loadWith(bin) {
  process.env.PDFTOTEXT_BIN = bin;
  const mod = await import(`../src/runtime/document-extract.js?bin=${encodeURIComponent(bin)}`);
  delete process.env.PDFTOTEXT_BIN;
  return mod.extractDocumentText;
}
const extract = await loadWith(stubBin);
const extractMissing = await loadWith(path.join(binDir, "does-not-exist"));

test("non-PDF buffers are read as UTF-8 untouched", async () => {
  const out = await extract({ buffer: Buffer.from("héllo ✓\n"), mimeType: "text/plain", filename: "notes.txt" });
  assert.deepEqual(out, { text: "héllo ✓\n", metadata: { truncated: false, chars: 8 } });
});

test("text over maxChars is cut and reports the full length", async () => {
  const out = await extract({ buffer: Buffer.from("abcdefghij"), maxChars: 4 });
  assert.deepEqual(out, { text: "abcd", metadata: { truncated: true, chars: 10 } });
});

test("text exactly at maxChars is not marked truncated", async () => {
  const out = await extract({ buffer: Buffer.from("abcd"), maxChars: 4 });
  assert.equal(out.metadata.truncated, false);
});

test("a .pdf name or pdf mime type without %PDF- magic bytes falls back to UTF-8", async () => {
  const out = await extract({ buffer: Buffer.from("plain text FAIL"), mimeType: "Application/PDF", filename: "x.PDF" });
  assert.equal(out.text, "plain text FAIL");
  assert.equal(out.error, undefined);
});

test("PDF bytes go to pdftotext over stdin and the output is trimmed", async () => {
  const out = await extract({ buffer: Buffer.from("%PDF-1.7 body"), mimeType: "", filename: "" });
  assert.equal(out.text, "extracted:-q,-layout,-enc,UTF-8,-,-:%PDF-1.7 body");
  assert.deepEqual(out.metadata, { truncated: false, chars: out.text.length });
});

test("extracted PDF text over maxChars is cut after trimming", async () => {
  const out = await extract({ buffer: Buffer.from("%PDF-1.7 body"), maxChars: 9 });
  assert.equal(out.text, "extracted");
  assert.equal(out.metadata.truncated, true);
});

test("a pdftotext failure returns empty text with the error instead of the raw PDF bytes", async () => {
  const out = await extract({ buffer: Buffer.from("%PDF-1.7 FAIL") });
  assert.equal(out.text, "");
  assert.deepEqual(out.metadata, {});
  assert.match(out.error, /Command failed/);
});

test("a missing pdftotext binary reports it is not installed", async () => {
  const out = await extractMissing({ buffer: Buffer.from("%PDF-1.4 body") });
  assert.deepEqual(out, { text: "", metadata: {}, error: "pdftotext not installed" });
});

test("checkPdftotext reports a missing binary", async () => {
  assert.equal(await checkPdftotext("/nonexistent/pdftotext"), false);
});

test("checkPdftotext accepts an installed binary", { skip: !(await checkPdftotext()) && "pdftotext not installed" }, async () => {
  assert.equal(await checkPdftotext(), true);
});
