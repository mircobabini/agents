import test from "node:test";
import assert from "node:assert/strict";
import { extractDocumentText, isLegacyDocDocument } from "../src/runtime/document-extract.js";
import { extractLegacyDoc, extractLegacyDocText, isOleBuffer, openCompoundFile, readTableParagraphs } from "../src/runtime/legacy-doc-extract.js";
import { threadDocumentKind } from "../src/runtime/thread-attachments.js";
import { buildDocx, buildZip } from "./fixtures/docx.mjs";
import { buildLegacyDoc, sampleLegacyDoc, SAMPLE_DOC_TEXT } from "./fixtures/legacy-doc.mjs";

const DOC_MIME = "application/msword";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const extract = (buffer, filename = "notes.doc") => extractDocumentText({ buffer, mimeType: DOC_MIME, filename });
const failure = (error) => ({ text: "", metadata: {}, error });
// Offset of the WordDocument stream (it starts with the Word magic and nFib).
const fibOffset = (doc) => doc.indexOf(Buffer.from([0xec, 0xa5, 0xc1, 0x00]));

test("isLegacyDocDocument matches the legacy Word MIME type or the .doc extension", () => {
  assert.equal(isLegacyDocDocument({ mimeType: DOC_MIME }), true);
  assert.equal(isLegacyDocDocument({ filename: "Brief.DOC" }), true);
  assert.equal(isLegacyDocDocument({ mimeType: "application/octet-stream", filename: "brief.doc" }), true);
  assert.equal(isLegacyDocDocument({ mimeType: DOCX_MIME, filename: "brief.docx" }), false);
  assert.equal(isLegacyDocDocument({ mimeType: "text/plain", filename: "doc.txt" }), false);
});

test("threadDocumentKind names a legacy Word file DOC by extension or MIME type", () => {
  assert.equal(threadDocumentKind({ name: "notes.doc" }), "DOC");
  assert.equal(threadDocumentKind({ name: "download", mimetype: DOC_MIME }), "DOC");
  assert.equal(threadDocumentKind({ name: "notes.docx", mimetype: DOCX_MIME }), "DOCX");
  assert.equal(threadDocumentKind({ name: "notes.dot" }), null);
});

test("extractDocumentText reads a real .doc end to end: paragraphs, non-ASCII text and a table", async () => {
  const buffer = sampleLegacyDoc();
  assert.equal(isOleBuffer(buffer), true);
  const out = await extract(buffer);
  assert.deepEqual(out, { text: SAMPLE_DOC_TEXT, metadata: { truncated: false, chars: SAMPLE_DOC_TEXT.length } });
  // The MIME type alone or the extension alone is enough.
  assert.equal((await extractDocumentText({ buffer, mimeType: DOC_MIME, filename: "download" })).text, SAMPLE_DOC_TEXT);
  assert.equal((await extractDocumentText({ buffer, filename: "NOTES.DOC" })).text, SAMPLE_DOC_TEXT);
});

test("extracted DOC text over maxChars is cut and reports the document length", async () => {
  const out = await extractDocumentText({ buffer: sampleLegacyDoc(), filename: "notes.doc", maxChars: 13 });
  assert.equal(out.text, "Project-alpha");
  assert.equal(out.metadata.truncated, true);
  // Reading stopped early, so the length is the document's own character count.
  const doc = sampleLegacyDoc();
  assert.equal(out.metadata.chars, doc.readInt32LE(fibOffset(doc) + 76));
});

test("reading stops at maxChars instead of rendering the whole text first", () => {
  const paragraph = `${"project-alpha ".repeat(20)}\r`;
  const doc = buildLegacyDoc([{ text: paragraph.repeat(40), compressed: true }]);
  const whole = extractLegacyDoc(doc);
  assert.equal(whole.cut, false);
  assert.equal(whole.chars, whole.text.length);
  const part = extractLegacyDoc(doc, { maxChars: 500 });
  assert.equal(part.cut, true);
  assert.equal(part.chars, paragraph.length * 40);
  assert.ok(part.text.length <= 500 && part.text.length > 400, String(part.text.length));
  assert.ok(whole.text.startsWith(part.text));
});

test("pieces that reuse the same bytes cannot make the text longer than the stream", async () => {
  // 300 pieces of 3000 characters all pointing at one 3000-byte run: a 10 KB
  // file that would otherwise decode to 900,000 characters.
  const block = "a".repeat(3000);
  const pieces = [{ text: block, compressed: true }];
  for (let i = 1; i < 300; i++) pieces.push({ text: block, compressed: true, reuse: 0 });
  const doc = buildLegacyDoc(pieces);
  assert.ok(doc.length < 12 * 1024, String(doc.length));
  assert.deepEqual(await extract(doc), failure("corrupt Word document (bad text length)"));

  // Still inside the stream size, the shared bytes are read but never past maxChars.
  const small = buildLegacyDoc([{ text: "b".repeat(1000), compressed: true }, { text: "b".repeat(1000), compressed: true, reuse: 0 }]);
  const out = await extractDocumentText({ buffer: small, filename: "notes.doc", maxChars: 50 });
  assert.deepEqual(out, { text: "b".repeat(50), metadata: { truncated: true, chars: 2000 } });
});

test("a paragraph property page listed many times is read once", () => {
  // One page (at 512) describing one table paragraph, referenced 1000 times.
  const word = Buffer.alloc(1024);
  const page = 512;
  word[page + 511] = 1;                    // one paragraph on the page
  word.writeUInt32LE(100, page);           // its text range
  word.writeUInt32LE(200, page + 4);
  word[page + 8] = 200;                    // its properties start at page + 400
  word[page + 400] = 3;                    // 5 bytes: style index, then one sprm
  word.writeUInt16LE(0x2416, page + 403);  // sprmPFInTable
  word[page + 405] = 1;
  const count = 1000;
  const table = Buffer.alloc((count + 1) * 4 + count * 4);
  for (let i = 0; i < count; i++) table.writeUInt32LE(1, (count + 1) * 4 + i * 4);
  assert.deepEqual(readTableParagraphs(word, table, 0, table.length), [[100, 200, 1]]);
});

test("single-byte and UTF-16 pieces are both decoded, through the mini stream", () => {
  const doc = buildLegacyDoc([
    { text: "Project-alpha caf\xe9 \x805 \x93quoted\x94\r", compressed: true },
    { text: "αλφα テスト\r" },
    { text: "last line\r", compressed: true },
  ]);
  assert.equal(extractLegacyDocText(doc), "Project-alpha café €5 “quoted”\nαλφα テスト\nlast line");
  // The table stream of this file is under the mini-stream cutoff.
  assert.ok(openCompoundFile(doc).readStream("1Table").length < 4096);
});

test("the table stream is picked by the FIB flag and property modifiers before the piece table are skipped", () => {
  const pieces = [{ text: "Example Customer\r", compressed: true }];
  const doc = buildLegacyDoc(pieces, { flags: 0, tableName: "0Table", prc: Buffer.from([0x01, 0x02, 0x03, 0x04]) });
  assert.equal(extractLegacyDocText(doc), "Example Customer");
  // The flag asks for 1Table, which this file does not have.
  assert.throws(() => extractLegacyDocText(buildLegacyDoc(pieces, { tableName: "0Table" })), /no table stream/);
});

test("only the main text is read, not the footnote and header text stored after it", () => {
  const body = "Body text\r";
  const doc = buildLegacyDoc([{ text: `${body}Footnote text\rHeader text\r`, compressed: true }], { ccpText: body.length });
  assert.equal(extractLegacyDocText(doc), "Body text");
});

test("field instructions are dropped, field results kept, control characters mapped", () => {
  const doc = buildLegacyDoc([{
    text: "See \x13 HYPERLINK \"https://example.test/a\" \x14the page\x15 now\r"
      + "Page \x13 PAGE \x14\x13 nested \x143\x15\x15 of 9\r"
      + "one\x0btwo\tthree\r"
      + "non\x1ebreaking co\x1foperate pic\x01ture\x08 note\x02\r"
      + "page one\x0cpage two\r",
    compressed: true,
  }]);
  assert.equal(extractLegacyDocText(doc), [
    "See the page now",
    "Page 3 of 9",
    "one\ntwo\tthree",
    "non-breaking cooperate picture note",
    "page one",
    "page two",
  ].join("\n"));
});

test("an unbalanced field mark does not swallow the rest of the text", () => {
  const doc = buildLegacyDoc([{ text: "before \x13 never closed\rafter\r", compressed: true }]);
  assert.equal(extractLegacyDocText(doc), "before  never closed\nafter");
});

test("without paragraph properties table cells still come out as rows", () => {
  const doc = buildLegacyDoc([{ text: "Before\rItem\x07Cost\x07\x07Hosting\x0710\x07\x07After\r", compressed: true }]);
  assert.equal(extractLegacyDocText(doc), "Before\n| Item | Cost |\n| Hosting | 10 |\nAfter");
});

test("a .doc that is not an OLE file reports an error instead of raw bytes", async () => {
  assert.deepEqual(await extract(Buffer.from("plain text saved with a .doc name")), failure("not a legacy Word document (no OLE header)"));
  assert.deepEqual(await extract(Buffer.from("<html><body>Sign in to continue</body></html>")), failure("not a legacy Word document (no OLE header)"));
  assert.deepEqual(await extract(Buffer.from("{\\rtf1\\ansi Project-alpha}")), failure("RTF content in a .doc file is not supported"));
  assert.deepEqual(await extract(Buffer.alloc(0)), failure("not a legacy Word document (no OLE header)"));
});

test("a DOCX saved with a .doc name is read as DOCX; another ZIP reports an error", async () => {
  const docx = buildDocx("<w:p><w:r><w:t>Quarterly plan alpha</w:t></w:r></w:p>");
  assert.deepEqual(await extract(docx), { text: "Quarterly plan alpha", metadata: { truncated: false, chars: 20 } });
  assert.deepEqual(await extract(buildZip({ "other.xml": "<x/>" })), failure("not a Word document (no word/document.xml)"));
});

test("an OLE file that is not a Word document reports an error", async () => {
  const doc = sampleLegacyDoc();
  const name = doc.indexOf(Buffer.from("WordDocument", "utf16le"));
  doc.write("Workbook\0\0\0\0", name, "utf16le");
  assert.deepEqual(await extract(doc), failure("not a Word document (no WordDocument stream)"));
});

test("a truncated .doc reports an error, never partial text", async () => {
  const doc = sampleLegacyDoc();
  for (const length of [8, 100, 511, 512, 1024, 4096]) {
    const out = await extract(doc.subarray(0, length));
    assert.equal(out.text, "", `cut at ${length}`);
    assert.match(out.error, /^corrupt OLE file \(/, `cut at ${length}`);
  }
  // Further in, a cut either loses a sector the text needs or none at all.
  for (let length = 4096; length < doc.length; length += 256) {
    const out = await extract(doc.subarray(0, length));
    if (out.error) assert.match(out.error, /^corrupt (OLE file|Word document) \(/, `cut at ${length}`);
    else assert.equal(out.text, SAMPLE_DOC_TEXT, `cut at ${length}`);
  }
});

test("a sector chain that loops is refused", async () => {
  // Directory chain: FAT sector 0 is file sector 0 here, the directory is sector 1.
  const dirLoop = buildLegacyDoc([{ text: "Project-alpha\r", compressed: true }]);
  dirLoop.writeUInt32LE(1, 512 + 1 * 4);
  assert.deepEqual(await extract(dirLoop), failure("corrupt OLE file (sector chain loop)"));

  // WordDocument chain: its second sector points back at its first.
  const streamLoop = buildLegacyDoc([{ text: "Project-alpha\r", compressed: true }]);
  const wordStart = streamLoop.readUInt32LE(2 * 512 + 128 + 116);
  streamLoop.writeUInt32LE(wordStart, 512 + (wordStart + 1) * 4);
  assert.deepEqual(await extract(streamLoop), failure("corrupt OLE file (sector chain loop)"));

  // Mini stream chain (the table stream, two mini sectors with six pieces):
  // its first mini sector points at itself.
  const miniLoop = buildLegacyDoc(Array.from({ length: 6 }, () => ({ text: "Project-alpha\r", compressed: true })));
  assert.equal(extractLegacyDocText(miniLoop).split("\n").length, 6);
  miniLoop.writeUInt32LE(0, 3 * 512);
  assert.deepEqual(await extract(miniLoop), failure("corrupt OLE file (sector chain loop)"));

  // DIFAT chain pointing at itself.
  const difatLoop = buildLegacyDoc([{ text: "Project-alpha\r", compressed: true }]);
  difatLoop.writeUInt32LE(2, 68);
  difatLoop.writeUInt32LE(2, 3 * 512 + 508);
  const out = await extract(difatLoop);
  assert.equal(out.text, "");
  assert.match(out.error, /^corrupt OLE file \(/);
});

test("sector indexes outside the file are refused", async () => {
  const patched = (offset, value) => {
    const doc = buildLegacyDoc([{ text: "Project-alpha\r", compressed: true }]);
    doc.writeUInt32LE(value, offset);
    return extract(doc);
  };
  const outOfRange = failure("corrupt OLE file (sector out of range)");
  assert.deepEqual(await patched(48, 0x00ffffff), outOfRange);               // first directory sector
  assert.deepEqual(await patched(76, 0x00ffffff), outOfRange);               // first FAT sector
  assert.deepEqual(await patched(2 * 512 + 128 + 116, 5000), outOfRange);    // WordDocument start sector
  assert.deepEqual(await patched(512 + 1 * 4, 5000), outOfRange);            // directory chain continues past the file
  assert.deepEqual(await patched(2 * 512 + 2 * 128 + 116, 5000), failure("corrupt OLE file (mini sector out of range)"));
  assert.deepEqual(await patched(2 * 512 + 76, 9), failure("corrupt OLE file (bad directory tree)"));
  // A directory entry that is its own sibling.
  assert.deepEqual(await patched(2 * 512 + 128 + 72, 1), failure("corrupt OLE file (bad directory tree)"));
});

test("a stream declared larger than the cap is refused before it is read", async () => {
  const doc = buildLegacyDoc([{ text: "Project-alpha\r", compressed: true }]);
  doc.writeUInt32LE(64 * 1024 * 1024, 2 * 512 + 128 + 120);
  assert.deepEqual(await extract(doc), failure("OLE stream is larger than 16 MB"));
});

test("a password-protected .doc reports it instead of returning garbage", async () => {
  const doc = sampleLegacyDoc();
  const fib = fibOffset(doc);
  assert.ok(fib > 0);
  doc[fib + 11] |= 0x01;   // fEncrypted
  assert.deepEqual(await extract(doc), failure("password-protected or encrypted Word document"));
});

test("a Word 95 or older file and a damaged Word header report an error", async () => {
  const old = sampleLegacyDoc();
  old.writeUInt16LE(0x0065, fibOffset(old) + 2);
  assert.deepEqual(await extract(old), failure("Word 95 or older document, not supported"));

  const damaged = sampleLegacyDoc();
  damaged.writeUInt16LE(0x1234, fibOffset(damaged));
  assert.deepEqual(await extract(damaged), failure("corrupt Word document (bad header)"));
});

test("a damaged piece table reports an error instead of partial text", async () => {
  const build = () => buildLegacyDoc([{ text: "Project-alpha\r", compressed: true }, { text: "second piece\r" }]);
  const tableAt = 4 * 512;        // mini stream container: the table stream starts here
  const clxAt = tableAt + 16;     // Pcdt marker, 4-byte size, then 3 CPs and 2 piece descriptors
  const cases = [
    [(doc) => { doc[clxAt] = 0x07; }, "corrupt Word document (bad piece table)"],                           // not a Pcdt
    [(doc) => doc.writeUInt32LE(0x7fffffff, clxAt + 1), "corrupt Word document (bad piece table)"],         // size past the stream
    [(doc) => doc.writeUInt32LE(5, clxAt + 5), "corrupt Word document (bad piece table)"],                  // first piece does not start at 0
    [(doc) => doc.writeUInt32LE(0x00ffff00, clxAt + 5 + 12 + 2), "corrupt Word document (text outside the stream)"],
    [(doc) => doc.writeInt32LE(4000, doc.readUInt32LE(2 * 512 + 128 + 116) * 512 + 512 + 76), "corrupt Word document (bad piece table)"],   // ccpText past the pieces
    [(doc) => doc.writeInt32LE(5000, doc.readUInt32LE(2 * 512 + 128 + 116) * 512 + 512 + 76), "corrupt Word document (bad text length)"],   // ccpText past the stream
    [(doc) => doc.writeInt32LE(-1, doc.readUInt32LE(2 * 512 + 128 + 116) * 512 + 512 + 76), "corrupt Word document (bad text length)"],
  ];
  for (const [damage, error] of cases) {
    const doc = build();
    damage(doc);
    assert.deepEqual(await extract(doc), failure(error));
  }
});

test("random damage never throws and never hangs", async () => {
  const started = Date.now();
  const sources = [sampleLegacyDoc(), buildLegacyDoc([{ text: "Project-alpha\r", compressed: true }, { text: "αλφα\x07\x07\r" }])];
  let seed = 42;
  const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
  for (let round = 0; round < 3000; round++) {
    const doc = Buffer.from(sources[round % sources.length]);
    for (let n = 1 + (random() % 6); n > 0; n--) {
      const at = random() % doc.length;
      if (random() % 2) doc[at] = random() & 0xff;
      else doc.writeUInt32LE(random() % 3 ? random() % 64 : 0xfffffff0 + (random() % 16), Math.min(at, doc.length - 4));
    }
    const out = await extract(doc);
    assert.equal(typeof out.text, "string");
    assert.ok(out.error === undefined || (typeof out.error === "string" && out.error.length < 120));
  }
  assert.ok(Date.now() - started < 20000, `took ${Date.now() - started} ms`);
});
