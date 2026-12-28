// Published artifact bundle storage (lib/published-artifacts-storage.ts): path guard, reads, listing, HTML base injection.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as StorageModule from "../lib/published-artifacts-storage";

const dataDir = mkdtempSync(join(tmpdir(), "published-artifacts-"));
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const {
  PUBLISHED_BUNDLES_ROOT,
  bundleDir,
  resolveBundlePath,
  bundleFileExists,
  readBundleFile,
  openBundleFile,
  streamBundleFd,
  writeBundleFile,
  listBundleFiles,
  bundleSize,
  deleteBundle,
  mimeForPath,
  injectBaseHref,
  injectFrameHelper,
}: typeof StorageModule = await import("../lib/published-artifacts-storage" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

test("bundles live under DATA_DIR/published-artifacts/<code>", () => {
  assert.equal(PUBLISHED_BUNDLES_ROOT, join(dataDir, "published-artifacts"));
  assert.equal(bundleDir("abc123"), join(dataDir, "published-artifacts", "abc123"));
});

test("resolveBundlePath keeps nested paths inside the bundle", () => {
  const root = bundleDir("acme");
  assert.equal(resolveBundlePath("acme", "index.html"), join(root, "index.html"));
  assert.equal(resolveBundlePath("acme", "assets//app.js"), join(root, "assets", "app.js"));
  assert.equal(resolveBundlePath("acme", "a/../b.css"), join(root, "b.css"));
  assert.equal(resolveBundlePath("acme", ""), root);
});

test("resolveBundlePath blocks parent, absolute, and sibling-prefix escapes", () => {
  for (const rel of ["../other/index.html", "a/../../x", "/etc/passwd", "../acme-evil/index.html", "..", `${dataDir}/agents.db`]) {
    assert.throws(() => resolveBundlePath("acme", rel), /Path traversal blocked/, rel);
  }
});

test("writeBundleFile creates folders and refuses to write outside the bundle", () => {
  assert.equal(writeBundleFile("acme", "assets/css/site.css", "body{}"), 6);
  assert.equal(writeBundleFile("acme", "data.bin", Buffer.from([0, 1, 2])), 3);
  assert.equal(readBundleFile("acme", "assets/css/site.css").toString(), "body{}");
  assert.throws(() => writeBundleFile("acme", "../escaped.txt", "x"), /Path traversal blocked/);
  assert.equal(existsSync(join(PUBLISHED_BUNDLES_ROOT, "escaped.txt")), false);
});

test("bundleFileExists is true only for regular files inside the bundle", () => {
  writeBundleFile("exists", "index.html", "<p>hi</p>");
  writeBundleFile("exists", "dir/inner.txt", "x");
  writeBundleFile("sibling", "secret.txt", "s");
  assert.equal(bundleFileExists("exists", "index.html"), true);
  assert.equal(bundleFileExists("exists", "dir"), false);
  assert.equal(bundleFileExists("exists", ""), false);
  assert.equal(bundleFileExists("exists", "missing.html"), false);
  assert.equal(bundleFileExists("exists", "../sibling/secret.txt"), false);
  assert.equal(bundleFileExists("missing-bundle", "index.html"), false);
});

test("listBundleFiles walks nested folders, sorts by path, and skips symlinks", () => {
  writeBundleFile("listing", "z.txt", "zz");
  writeBundleFile("listing", "a/b/c.txt", "c");
  writeBundleFile("listing", "index.html", "<html></html>");
  const outside = join(dataDir, "outside.txt");
  writeFileSync(outside, "outside");
  symlinkSync(outside, join(bundleDir("listing"), "link.txt"));
  mkdirSync(join(bundleDir("listing"), "empty"));
  assert.deepEqual(listBundleFiles("listing"), [
    { path: "a/b/c.txt", size: 1 },
    { path: "index.html", size: 13 },
    { path: "z.txt", size: 2 },
  ]);
  assert.equal(bundleSize("listing"), 16);
  assert.deepEqual(listBundleFiles("never-written"), []);
  assert.equal(bundleSize("never-written"), 0);
});

test("deleteBundle removes the bundle directory and is idempotent", () => {
  writeBundleFile("doomed", "index.html", "x");
  writeBundleFile("keeper", "index.html", "x");
  assert.equal(deleteBundle("doomed"), true);
  assert.equal(existsSync(bundleDir("doomed")), false);
  assert.equal(deleteBundle("doomed"), true);
  assert.equal(bundleFileExists("keeper", "index.html"), true);
});

test("mimeForPath maps known extensions case-insensitively and defaults to octet-stream", () => {
  assert.equal(mimeForPath("index.HTML"), "text/html; charset=utf-8");
  assert.equal(mimeForPath("a/b/app.mjs"), "application/javascript; charset=utf-8");
  assert.equal(mimeForPath("logo.svg"), "image/svg+xml");
  assert.equal(mimeForPath("song.mp3"), "audio/mpeg");
  assert.equal(mimeForPath("payload.exe"), "application/octet-stream");
  assert.equal(mimeForPath("Makefile"), "application/octet-stream");
  assert.equal(mimeForPath(".html"), "application/octet-stream");
});

test("injectBaseHref inserts after <head>, falls back to <html> or a prefix, and never adds a second base", () => {
  assert.equal(
    injectBaseHref('<html><head lang="en"><title>t</title></head></html>', "/artifacts/acme/"),
    '<html><head lang="en">\n  <base href="/artifacts/acme/"><title>t</title></head></html>',
  );
  assert.equal(
    injectBaseHref("<HTML><body>x</body></HTML>", "/a/"),
    '<HTML>\n<head><base href="/a/"></head><body>x</body></HTML>',
  );
  assert.equal(injectBaseHref("<p>bare</p>", "/a/"), '<!doctype html>\n<head><base href="/a/"></head>\n<p>bare</p>');
  const withBase = '<head><BASE href="/mine/"></head>';
  assert.equal(injectBaseHref(withBase, "/a/"), withBase);
});

test("injectBaseHref escapes quotes so the href cannot break out of the attribute", () => {
  const out = injectBaseHref("<head></head>", '/a/"><script>alert(1)</script>');
  assert.equal(out.includes('"><script>'), false);
  assert.match(out, /<base href="\/a\/&quot;><script>alert\(1\)<\/script>">/);
});

test("openBundleFile + streamBundleFd stream inclusive ranges, whole files, and empty ranges from one fd", async () => {
  writeBundleFile("stream", "clip.bin", "0123456789");
  const text = async (s: ReadableStream<Uint8Array>) => Buffer.from(await new Response(s).arrayBuffer()).toString();
  const range = (start: number, end: number) => {
    const f = openBundleFile("stream", "clip.bin");
    assert.equal(f.size, 10);
    return text(streamBundleFd(f.fd, start, end));
  };
  assert.equal(await range(0, 9), "0123456789");
  assert.equal(await range(2, 5), "2345");
  assert.equal(await range(4, 3), "");
  assert.throws(() => openBundleFile("stream", "../stream/../../x"), /Path traversal blocked/);
});

test("injectFrameHelper adds the framed-reload script once, after <head>", async () => {
  const { FRAME_RELOAD_MESSAGE } = await import("../lib/published-links-core.ts");
  const out = injectFrameHelper("<html><head><title>x</title></head><body></body></html>");
  assert.match(out, /<head>\n  <script>\(function\(\)\{if\(window\.parent===window\)return;/);
  assert.ok(out.includes(JSON.stringify(FRAME_RELOAD_MESSAGE)));
  assert.equal(out.match(/<script>/g)?.length, 1);
  assert.ok(injectFrameHelper("<p>hi</p>").startsWith("<script>"));
});
