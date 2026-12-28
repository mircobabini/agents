import test from "node:test";
import assert from "node:assert/strict";
import { extractDocumentText, docxXmlToText, isDocxDocument, readZipEntry } from "../src/runtime/document-extract.js";
import { buildDocx, buildZip, docxBody } from "./fixtures/docx.mjs";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const para = (text) => `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const cell = (text) => `<w:tc><w:tcPr/>${para(text)}</w:tc>`;
const row = (...cells) => `<w:tr>${cells.map(cell).join("")}</w:tr>`;

test("isDocxDocument matches the Word MIME type or the .docx extension", () => {
  assert.equal(isDocxDocument({ mimeType: DOCX_MIME }), true);
  assert.equal(isDocxDocument({ filename: "Brief.DOCX" }), true);
  assert.equal(isDocxDocument({ mimeType: "application/octet-stream", filename: "brief.docx" }), true);
  assert.equal(isDocxDocument({ mimeType: "application/msword", filename: "legacy.doc" }), false);
  assert.equal(isDocxDocument({ mimeType: "application/zip", filename: "bundle.zip" }), false);
});

test("readZipEntry reads deflated and stored entries and returns null for a missing one", async () => {
  for (const method of [8, 0]) {
    const zip = buildZip({ "a.txt": "alpha", "dir/b.txt": "bravo" }, { method });
    assert.equal((await readZipEntry(zip, "dir/b.txt")).toString(), "bravo");
    assert.equal((await readZipEntry(zip, "a.txt")).toString(), "alpha");
    assert.equal(await readZipEntry(zip, "missing.txt"), null);
  }
  await assert.rejects(readZipEntry(Buffer.from("not a zip at all, just text"), "a.txt"), /not a ZIP archive/);
});

test("readZipEntry refuses a truncated entry instead of returning partial bytes", async () => {
  const zip = buildZip({ "a.txt": "alpha bravo charlie" }, { method: 0 });
  // Point the central directory at more data than the archive holds.
  const central = zip.readUInt32LE(zip.length - 22 + 16);
  zip.writeUInt32LE(zip.length, central + 20);
  await assert.rejects(readZipEntry(zip, "a.txt"), /corrupt ZIP entry \(truncated\)/);
});

test("readZipEntry refuses an entry larger than maxBytes, stored or deflated", async () => {
  for (const method of [8, 0]) {
    const zip = buildZip({ "big.txt": "x".repeat(4096) }, { method });
    await assert.rejects(readZipEntry(zip, "big.txt", { maxBytes: 1024 }), /larger than/);
    // A central directory that understates the size is still caught by the inflate cap.
    const central = zip.readUInt32LE(zip.length - 22 + 16);
    zip.writeUInt32LE(10, central + 24);
    if (method === 8) await assert.rejects(readZipEntry(zip, "big.txt", { maxBytes: 1024 }), /larger than/);
  }
});

test("paragraphs become lines, tabs and breaks are kept, entities are decoded", () => {
  const xml = docxBody(
    para("Project alpha brief")
    + `<w:p><w:r><w:t>Owner:</w:t></w:r><w:r><w:tab/><w:t>Acme &amp; Co &lt;team&gt; caff&#232; &#x20AC;5</w:t></w:r></w:p>`
    + `<w:p><w:r><w:t>line one</w:t><w:br/><w:t>line two</w:t></w:r></w:p>`,
  );
  assert.equal(docxXmlToText(xml), "Project alpha brief\nOwner:\tAcme & Co <team> caffè €5\nline one\nline two");
});

test("tables become one pipe-separated line per row", () => {
  const xml = docxBody(para("Before") + `<w:tbl><w:tblPr/>${row("Item", "Cost")}${row("Hosting", "10")}</w:tbl>` + para("After"));
  assert.equal(docxXmlToText(xml), "Before\n| Item | Cost |\n| Hosting | 10 |\nAfter");
});

test("a multi-paragraph cell and a nested table stay inside their cell", () => {
  const nested = `<w:tbl>${row("x", "y")}</w:tbl>`;
  const xml = docxBody(`<w:tbl><w:tr><w:tc>${para("first")}${para("second")}</w:tc><w:tc>${nested}</w:tc></w:tr></w:tbl>`);
  assert.equal(docxXmlToText(xml), "| first second | x / y |");
});

test("deleted tracked changes and field instructions are not text", () => {
  const xml = docxBody(`<w:p><w:del><w:r><w:delText>removed</w:delText></w:r></w:del><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:t>kept</w:t></w:r></w:p>`);
  assert.equal(docxXmlToText(xml), "kept");
});

test("extractDocumentText reads a .docx attachment end to end", async () => {
  const buffer = buildDocx(para("Quarterly plan alpha") + `<w:tbl>${row("Owner", "Acme")}</w:tbl>`);
  const out = await extractDocumentText({ buffer, mimeType: DOCX_MIME, filename: "plan.docx" });
  assert.deepEqual(out, { text: "Quarterly plan alpha\n| Owner | Acme |", metadata: { truncated: false, chars: 37 } });
});

test("extracted DOCX text over maxChars is cut and reports the full length", async () => {
  const out = await extractDocumentText({ buffer: buildDocx(para("abcdefghij")), filename: "x.docx", maxChars: 4 });
  assert.deepEqual(out, { text: "abcd", metadata: { truncated: true, chars: 10 } });
});

test("a ZIP named .docx without word/document.xml reports an error instead of raw bytes", async () => {
  const out = await extractDocumentText({ buffer: buildZip({ "other.xml": "<x/>" }), filename: "fake.docx" });
  assert.deepEqual(out, { text: "", metadata: {}, error: "not a Word document (no word/document.xml)" });
});

test("a ZIP that is not named or typed as DOCX keeps the old UTF-8 fallback", async () => {
  const buffer = buildZip({ "word/document.xml": docxBody(para("hidden")) });
  const out = await extractDocumentText({ buffer, mimeType: "application/zip", filename: "bundle.zip" });
  assert.equal(out.error, undefined);
  assert.equal(out.text, buffer.toString("utf8"));
});

test("tab-stop definitions in w:tabs are not emitted as tabs", () => {
  const xml = docxBody(`<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/><w:tab w:val="right" w:pos="9000"/></w:tabs></w:pPr><w:r><w:t>Contents</w:t><w:tab/><w:t>3</w:t></w:r></w:p>`);
  assert.equal(docxXmlToText(xml), "Contents\t3");
});

test("a text box is read once, from mc:Choice, not again from mc:Fallback", () => {
  const box = `<w:txbxContent>${para("Box")}</w:txbxContent>`;
  const xml = docxBody(`<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing>${box}</w:drawing></mc:Choice><mc:Fallback><w:pict>${box}</w:pict></mc:Fallback></mc:AlternateContent></w:r><w:r><w:t>after</w:t></w:r></w:p>`);
  assert.equal(docxXmlToText(xml), "Box\nafter");
});

test("an unclosed < does not make the scan quadratic", () => {
  const started = Date.now();
  assert.equal(docxXmlToText(docxBody(para("ok")) + "<".repeat(200_000)), "ok");
  assert.equal(docxXmlToText(`<w:p><w:r><w:t>${"<".repeat(200_000)}`), "");
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test("word/document.xml over the size cap reports an error before parsing", async () => {
  const buffer = buildDocx(para("x".repeat(9 * 1024 * 1024)));
  const out = await extractDocumentText({ buffer, mimeType: DOCX_MIME, filename: "huge.docx" });
  assert.equal(out.text, "");
  assert.match(out.error, /word\/document\.xml is larger than 8 MB/);
});

test("a .docx that is not a ZIP reports an error instead of raw bytes", async () => {
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504, 0x41)]);
  const expected = { text: "", metadata: {}, error: "not a ZIP-based Word document (encrypted or legacy .doc?)" };
  assert.deepEqual(await extractDocumentText({ buffer: ole, mimeType: DOCX_MIME, filename: "locked.docx" }), expected);
  assert.deepEqual(await extractDocumentText({ buffer: Buffer.from("not a zip"), filename: "renamed.docx" }), expected);
});
