import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { processDiscordFiles } from "../src/platforms/discord/file-download.js";
import { buildFileFailureNote } from "../src/runtime/file-intake.js";
import { buildDocx } from "./fixtures/docx.mjs";
import { sampleLegacyDoc, SAMPLE_DOC_TEXT } from "./fixtures/legacy-doc.mjs";
import { checkPdftotext } from "../src/runtime/document-extract.js";
import { minimalPdf } from "./fixtures/minimal-pdf.mjs";

function attachment(name, extra = {}) {
  return { id: name, name, contentType: "text/plain", size: 4, url: `https://files.example.test/${name}`, ...extra };
}

test("stalled fetch aborts and becomes a per-file note", { timeout: 1000 }, async (t) => {
  // Keep the event loop alive while the unreferenced abort timer fires.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  let signal;
  t.mock.method(globalThis, "fetch", async (_url, opts) => {
    signal = opts.signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const result = await processDiscordFiles({ attachments: [attachment("stalled.txt")], downloadTimeoutMs: 10 });
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, true);
  assert.match(result.notes[0], /stalled.txt — download failed:.*timeout/i);
  assert.equal(result.inlineText, null);
  assert.deepEqual(result.savedFiles, []);
});

test("default intake timeout matches the 120-second download bound", async (t) => {
  const realTimeout = AbortSignal.timeout;
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timeouts.push(ms);
    return realTimeout(ms);
  });
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    assert.ok(signal instanceof AbortSignal);
    return new Response("body");
  });
  await processDiscordFiles({ attachments: [attachment("good.txt")] });
  assert.deepEqual(timeouts, [120000]);
});

test("body download failures and HTTP errors become per-file notes", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => url.endsWith("body.txt")
    ? { ok: true, arrayBuffer: async () => { throw new Error("body aborted"); } }
    : { ok: false, status: 503, statusText: "Unavailable" });
  const result = await processDiscordFiles({ attachments: [attachment("body.txt"), attachment("http.txt")] });
  assert.deepEqual(result.notes, [
    "[Attached file: body.txt — download failed: body aborted]",
    "[Attached file: http.txt — download failed: HTTP 503 Unavailable]",
  ]);
});

test("good attachments are processed alongside a failing attachment", async (t) => {
  const imageBytes = new Uint8Array([1, 2, 3]);
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("broken.txt")) throw new Error("offline");
    return new Response(url.endsWith("image.png") ? imageBytes : "readable contents");
  });
  const result = await processDiscordFiles({ attachments: new Map([
    ["bad", attachment("broken.txt")], ["good", attachment("good.txt")],
    ["image", attachment("image.png", { contentType: "image/png" })],
  ]) });
  assert.equal(result.inlineText, "--- Attached file: good.txt ---\nreadable contents\n--- End of good.txt ---");
  assert.deepEqual(result.notes, ["[Attached file: broken.txt — download failed: offline]"]);
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].mediaType, "image/png");
  assert.deepEqual(result.images[0].buffer, Buffer.from(imageBytes));
  assert.deepEqual(result.savedFiles, []);
});

test("audio is still saved without elevated permissions while binaries stay gated", async (t) => {
  const saveRoot = await mkdtemp(resolve(".discord-intake-test-"));
  t.after(() => rm(saveRoot, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => new Response("bytes"));
  const result = await processDiscordFiles({
    attachments: [
      attachment("voice.ogg", { contentType: "audio/ogg" }),
      attachment("archive.zip", { contentType: "application/zip" }),
    ],
    saveRoot,
  });
  assert.equal(result.savedFiles.length, 1);
  assert.equal(result.savedFiles[0].name, "voice.ogg");
  assert.equal(await readFile(result.savedFiles[0].path, "utf8"), "bytes");
  assert.equal(result.inlineText, null);
  assert.ok(result.notes.some((note) => note.includes("archive.zip") && note.includes("its content is not available to you") && !note.includes("saved path")));
});

test("a PDF is text-inlined for a user who may not save files, and is not written to disk", { skip: !(await checkPdftotext()) && "pdftotext not installed" }, async (t) => {
  const saveRoot = await mkdtemp(resolve(".discord-intake-test-"));
  t.after(() => rm(saveRoot, { recursive: true, force: true }));
  const pdf = minimalPdf("Quarterly plan alpha");
  t.mock.method(globalThis, "fetch", async () => new Response(pdf));
  const result = await processDiscordFiles({
    attachments: [attachment("report.pdf", { contentType: "application/pdf", size: pdf.length })],
    saveRoot,
  });
  assert.match(result.inlineText, /--- Attached PDF: report\.pdf ---\nQuarterly plan alpha/);
  assert.deepEqual(result.savedFiles, []);
  assert.deepEqual(result.notes, []);
});

for (const saveAllowed of [false, true]) {
  test(`a .pdf without PDF magic bytes is not inlined as text (saveAllowed=${saveAllowed})`, async (t) => {
    const saveRoot = await mkdtemp(resolve(".discord-intake-test-"));
    t.after(() => rm(saveRoot, { recursive: true, force: true }));
    t.mock.method(globalThis, "fetch", async () => new Response("not really a pdf \u0000\u0001 binary"));
    const result = await processDiscordFiles({
      attachments: [attachment("report.pdf", { contentType: "application/pdf" })],
      saveAllowed,
      saveRoot,
    });
    assert.equal(result.inlineText, null);
    assert.equal(result.notes.length, 1);
    assert.match(result.notes[0], /report\.pdf .*not a readable PDF/);
    if (saveAllowed) {
      assert.match(result.notes[0], /read it from the saved path below with your file tools/);
      assert.doesNotMatch(result.notes[0], /not available to you/);
      assert.equal(result.savedFiles.length, 1);
    } else {
      assert.match(result.notes[0], /its content is not available to you/);
      assert.doesNotMatch(result.notes[0], /saved path/);
      assert.deepEqual(result.savedFiles, []);
    }
  });
}

test("a PDF over the extraction cap gets a note without running the extractor", async (t) => {
  const big = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(21 * 1024 * 1024)]);
  t.mock.method(globalThis, "fetch", async () => new Response(big));
  const result = await processDiscordFiles({ attachments: [attachment("huge.pdf", { contentType: "application/pdf", size: big.length })] });
  assert.equal(result.inlineText, null);
  assert.match(result.notes[0], /huge\.pdf .*over the 20\.0 MB text-extraction cap, text not inlined; its content is not available to you/);
});

test("over-budget text and unreadable binaries point save-allowed users at the saved copy", async (t) => {
  const big = "x".repeat(150 * 1024);
  t.mock.method(globalThis, "fetch", async (url) => new Response(url.endsWith(".zip") ? "zip" : big));
  const attachments = ["a.txt", "b.txt", "c.txt", "d.txt"].map((name) => attachment(name, { size: big.length }));
  attachments.push(attachment("archive.zip", { contentType: "application/zip" }));
  for (const saveAllowed of [true, false]) {
    const saveRoot = await mkdtemp(resolve(".discord-intake-test-"));
    t.after(() => rm(saveRoot, { recursive: true, force: true }));
    const result = await processDiscordFiles({ attachments, saveAllowed, saveRoot });
    const overBudget = result.notes.find((n) => n.includes("d.txt"));
    const archive = result.notes.find((n) => n.includes("archive.zip"));
    assert.match(overBudget, /over inline budget, not inlined/);
    for (const note of [overBudget, archive]) {
      if (saveAllowed) {
        assert.match(note, /read it from the saved path below with your file tools/);
        assert.doesNotMatch(note, /not available to you/);
      } else {
        assert.match(note, /its content is not available to you/);
        assert.doesNotMatch(note, /saved path/);
      }
    }
  }
});

test("empty intake and aggregate failure notes preserve the model-visible contract", async () => {
  assert.deepEqual(await processDiscordFiles({ attachments: [] }), { inlineText: null, savedFiles: [], images: [], notes: [] });
  for (const count of [1, 3]) {
    assert.equal(buildFileFailureNote(count), `[${count} file(s) were attached but could not be processed. Say so; do not describe their contents.]`);
  }
});

test("intake and history share every text MIME prefix and extension", async (t) => {
  const { TEXT_EXTENSIONS, TEXT_MIMETYPE_PREFIXES, isThreadTextFile } = await import("../src/runtime/thread-attachments.js");
  const files = [
    ...[...TEXT_EXTENSIONS].map((extension) => attachment(`report.${extension.toUpperCase()}`, { contentType: "application/octet-stream" })),
    ...TEXT_MIMETYPE_PREFIXES.map((mime, index) => attachment(`report-${index}.bin`, { contentType: (mime.endsWith("/") ? `${mime}plain` : mime).toUpperCase() })),
  ];
  t.mock.method(globalThis, "fetch", async () => new Response("example contents"));
  const result = await processDiscordFiles({ attachments: files });
  for (const file of files) {
    assert.equal(isThreadTextFile({ name: file.name, mimetype: file.contentType }), true);
    assert.ok(result.inlineText.includes(`--- Attached file: ${file.name} ---`), file.name);
  }
  assert.deepEqual(result.savedFiles, []);
  assert.deepEqual(result.notes, []);
});

test("a missing contentType falls back to the extension for images and octet-stream for notes", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("bytes"));
  const result = await processDiscordFiles({ attachments: [
    attachment("photo.jpg", { contentType: undefined }),
    attachment("blob.bin", { contentType: undefined, size: 5 }),
  ] });
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].mediaType, "image/jpeg");
  assert.deepEqual(result.notes, ["[Attached file: blob.bin (application/octet-stream, 5 B) — this format cannot be inlined, so its content is not available to you: say so plainly and do not describe or guess it; sending it again will not help]"]);
});

test("a DOCX attachment is text-extracted and inlined like a PDF", async (t) => {
  const saveRoot = await mkdtemp(resolve(".discord-intake-test-"));
  t.after(() => rm(saveRoot, { recursive: true, force: true }));
  const docx = buildDocx("<w:p><w:r><w:t>Quarterly plan alpha</w:t></w:r></w:p>");
  t.mock.method(globalThis, "fetch", async () => new Response(docx));
  const result = await processDiscordFiles({
    attachments: [attachment("plan.docx", { contentType: "", size: docx.length })],
    saveAllowed: true,
    saveRoot,
  });
  assert.match(result.inlineText, /--- Attached DOCX: plan\.docx ---\nQuarterly plan alpha\n/);
  assert.deepEqual(result.notes, []);
});

test("a legacy .doc attachment is text-extracted and inlined like a DOCX", async (t) => {
  const saveRoot = await mkdtemp(resolve(".discord-intake-test-"));
  t.after(() => rm(saveRoot, { recursive: true, force: true }));
  const doc = sampleLegacyDoc();
  t.mock.method(globalThis, "fetch", async () => new Response(doc));
  const result = await processDiscordFiles({
    attachments: [attachment("notes.doc", { contentType: "", size: doc.length })],
    saveAllowed: true,
    saveRoot,
  });
  assert.equal(result.inlineText, `--- Attached DOC: notes.doc ---\n${SAMPLE_DOC_TEXT}\n--- End of notes.doc ---`);
  assert.deepEqual(result.notes, []);
});
