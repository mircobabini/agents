import test from "node:test";
import assert from "node:assert/strict";
import { extractDocumentText, isPptxDocument } from "../src/runtime/document-extract.js";
import { processIncomingFiles } from "../src/runtime/file-intake.js";
import { buildZip } from "./fixtures/docx.mjs";

const slide = (text) => `<p:sld><p:cSld><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:cSld></p:sld>`;

test("PowerPoint detection accepts MIME or extension", () => {
  assert.ok(isPptxDocument({ filename: "Slides.PPTX" }));
  assert.ok(isPptxDocument({ mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" }));
  assert.equal(isPptxDocument({ filename: "archive.zip" }), false);
});

test("PowerPoint slide text uses numeric order, decodes entities, and skips notes and media", async () => {
  const buffer = buildZip({ "ppt/slides/slide10.xml": slide("Tenth"), "ppt/slides/slide2.xml": slide("Second &amp; last"),
    "ppt/slides/slide1.xml": slide("First"), "ppt/notesSlides/notesSlide1.xml": slide("Private notes"), "ppt/media/image1.png": "binary" });
  for (const method of [0, 8]) {
    const out = await extractDocumentText({ buffer: method === 8 ? buffer : buildZip({ "ppt/slides/slide1.xml": slide("First") }, { method }), filename: "slides.pptx" });
    assert.equal(out.text, method === 8 ? "First\n\nSecond & last\n\nTenth" : "First");
    assert.equal(out.metadata.truncated, false);
  }
});

test("PowerPoint output is bounded and malformed or oversized XML fails safely", async () => {
  const buffer = buildZip({ "ppt/slides/slide1.xml": slide("abcdefghij") });
  assert.deepEqual(await extractDocumentText({ buffer, filename: "slides.pptx", maxChars: 4 }), { text: "abcd", metadata: { truncated: true, chars: 10 } });
  for (const bad of [Buffer.from("not ZIP"), buildZip({ "other.xml": "<x/>" }), buffer.subarray(0, buffer.length - 30), buildZip({ "ppt/slides/slide1.xml": "x".repeat(8 * 1024 * 1024 + 1) })]) {
    const out = await extractDocumentText({ buffer: bad, filename: "slides.pptx" });
    assert.equal(out.text, "");
    assert.ok(out.error);
  }
});

test("PowerPoint shares an aggregate XML budget across slides", async () => {
  const xml = slide("x".repeat(5 * 1024 * 1024));
  const out = await extractDocumentText({ buffer: buildZip({ "ppt/slides/slide1.xml": xml, "ppt/slides/slide2.xml": xml }), filename: "slides.pptx", maxChars: 12 * 1024 * 1024 });
  assert.match(out.error, /larger than/);
});

test("PowerPoint reports truncation when later slides follow an exact-length first slide", async () => {
  const buffer = buildZip({ "ppt/slides/slide1.xml": slide("abcd"), "ppt/slides/slide2.xml": slide("second") });
  const out = await extractDocumentText({ buffer, filename: "slides.pptx", maxChars: 4 });
  assert.equal(out.text, "abcd");
  assert.equal(out.metadata.truncated, true);
});

test("PowerPoint file intake inlines actual slide text for users without disk permission", async () => {
  const buffer = buildZip({ "ppt/slides/slide1.xml": slide("Synthetic slide content") });
  const file = { name: "slides.pptx", mimetype: "application/octet-stream", size: buffer.length, url: "https://files.example.com/slides" };
  const result = await processIncomingFiles({ files: [file], describe: (f) => f, download: async () => buffer, workspace: "acme", threadId: "t1", saveRoot: "data/test-files", saveAllowed: false });
  assert.match(result.inlineText, /Attached PPTX: slides.pptx/);
  assert.match(result.inlineText, /Synthetic slide content/);
});

test("an image-only PowerPoint with blank slides reports empty text, not blank separators", async () => {
  const blank = slide("");
  const out = await extractDocumentText({ buffer: buildZip({ "ppt/slides/slide1.xml": blank, "ppt/slides/slide2.xml": blank, "ppt/slides/slide3.xml": blank }), filename: "slides.pptx" });
  assert.equal(out.text, "");
  const mixed = await extractDocumentText({ buffer: buildZip({ "ppt/slides/slide1.xml": blank, "ppt/slides/slide2.xml": slide("Visible"), "ppt/slides/slide3.xml": blank }), filename: "slides.pptx" });
  assert.equal(mixed.text, "Visible");
  const buffer = buildZip({ "ppt/slides/slide1.xml": blank, "ppt/slides/slide2.xml": blank });
  const file = { name: "blank.pptx", mimetype: "application/octet-stream", size: buffer.length, url: "https://files.example.com/blank" };
  const result = await processIncomingFiles({ files: [file], describe: (f) => f, download: async () => buffer, workspace: "acme", threadId: "t1", saveRoot: "data/test-files", saveAllowed: false });
  assert.doesNotMatch(result.inlineText || "", /Attached PPTX: blank.pptx/);
});

test("PowerPoint hitting the aggregate cap exactly reports the size cap, not ERR_OUT_OF_RANGE", async () => {
  const wrapper = slide("").length;
  const exact = slide("x".repeat(8 * 1024 * 1024 - wrapper));
  assert.equal(exact.length, 8 * 1024 * 1024);
  const out = await extractDocumentText({ buffer: buildZip({ "ppt/slides/slide1.xml": exact, "ppt/slides/slide2.xml": "" }), filename: "slides.pptx", maxChars: 12 * 1024 * 1024 });
  assert.equal(out.text, "");
  assert.match(out.error, /larger than/);
  assert.doesNotMatch(out.error, /out of range|ERR_OUT_OF_RANGE/i);
});
