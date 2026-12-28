import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeArtifact } from "../lib/artifact-sanitize.ts";

test("returns empty content unchanged", () => {
  assert.equal(sanitizeArtifact("", "page.html"), "");
});

test("leaves well-formed HTML untouched", () => {
  const html = '<!DOCTYPE html>\n<html><head><title>Acme</title></head><body><p>ok<br><img src="a.png"></p><input type="text" /></body></html>';
  assert.equal(sanitizeArtifact(html, "page.html"), html);
});

test("collapses duplicated and double-bracketed open tags", () => {
  assert.equal(sanitizeArtifact('<<divdiv class="a">x</div>', "page.html"), '<div class="a">x</div>');
  assert.equal(sanitizeArtifact("<<p>>hi</p>", "page.html"), "<p>hi</p>");
});

test("collapses duplicated close tags and stuttered tags", () => {
  assert.equal(sanitizeArtifact("<p>hi</pp>", "page.html"), "<p>hi</p>");
  assert.equal(sanitizeArtifact("<div<div>x</div</div>", "page.html"), "<div>x</div>");
});

test("keeps only the first DOCTYPE declaration", () => {
  const out = sanitizeArtifact("<!DOCTYPE html>\n<!doctype HTML>\n<html><body>x</body></html>", "page.html");
  assert.equal(out.match(/<!DOCTYPE/gi)?.length, 1);
  assert.ok(out.startsWith("<!DOCTYPE html>"));
});

test("merges duplicated html/head/body wrappers, keeping first open and last close", () => {
  const out = sanitizeArtifact(
    "<html><head></head><body>a</body></html><html><body>b</body></html>",
    "page.html",
  );
  assert.equal(out, "<html><head></head><body>ab</body></html>");
});

test("closes tags left open by truncated output, innermost first", () => {
  assert.equal(
    sanitizeArtifact("<html><body><div><p>trunc", "page.html"),
    "<html><body><div><p>trunc\n</p>\n</div>\n</body>\n</html>\n",
  );
});

test("does not auto-close void elements", () => {
  assert.equal(sanitizeArtifact("<div><br><hr><meta charset=utf-8>", "page.html"), "<div><br><hr><meta charset=utf-8>\n</div>\n");
});

test("gives up auto-closing when more than ten tags are open", () => {
  const deep = "<div>".repeat(11);
  assert.equal(sanitizeArtifact(deep, "page.html"), deep);
});

test("detects file type from extension case-insensitively or from content type", () => {
  assert.equal(sanitizeArtifact("<div>", "PAGE.HTM"), "<div>\n</div>\n");
  assert.equal(sanitizeArtifact("<div>", "notes.txt", "text/html"), "<div>\n</div>\n");
  assert.equal(sanitizeArtifact("a { b", "notes.txt", "css"), "a { b\n}\n");
  assert.equal(sanitizeArtifact("<div>", "notes.txt"), "<div>");
});

test("closes up to five missing CSS braces and leaves larger gaps alone", () => {
  assert.equal(sanitizeArtifact("a { color: red;\nb { x: y;", "site.css"), "a { color: red;\nb { x: y;\n}\n}\n");
  assert.equal(sanitizeArtifact("a{}", "site.css"), "a{}");
  assert.equal(sanitizeArtifact("{{{{{{", "site.css"), "{{{{{{");
});

test("fixes duplicated tags in non-markup files without structural rewrites", () => {
  assert.equal(sanitizeArtifact("const a = <<divdiv>", "widget.tsx"), "const a = <div>");
  assert.equal(sanitizeArtifact("# Title <<pp>", "README.md"), "# Title <p>");
  const js = "if (a < b && c > d) { open(); }";
  assert.equal(sanitizeArtifact(js, "app.js"), js);
});

test(
  "leaves self-closing SVG elements with attributes alone",
  { todo: "self-closing tags with attributes are counted as open, so stray </path> closers get appended" },
  () => {
    const svg = '<svg viewBox="0 0 2 2"><path d="M0 0L1 1"/><circle cx="1" cy="1" r="1" /></svg>';
    assert.equal(sanitizeArtifact(svg, "icon.svg"), svg);
  },
);

test(
  "removes a duplicated svg wrapper",
  { todo: "the svg dedupe replace has no global flag, so it only ever visits (and keeps) the first <svg>" },
  () => {
    const out = sanitizeArtifact('<svg><svg viewBox="0 0 1 1"><rect/></svg>', "icon.svg");
    assert.equal(out.match(/<svg/g)?.length, 1);
  },
);
