/**
 * On-disk storage for published artifact bundles.
 *
 * Every published artifact is a directory at
 *   <DATA_DIR>/published-artifacts/<short_code>/
 * containing the files exactly as the author wrote them, with one chosen
 * as the root (default index.html). The DB row carries only metadata —
 * see lib/db.ts:DbPublishedArtifact.
 *
 * All file I/O goes through this module so the path-traversal guard and
 * the bundle root location stay in one place.
 */
import {
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { appConfig } from "@/config/app";
import { atomicReplaceDir, isUploadTempName, maxBundleBytes, type BundleWrite } from "./publish-dir";

export const PUBLISHED_BUNDLES_ROOT = join(
  appConfig.paths.dataDir,
  "published-artifacts",
);

/** Largest total bundle size we accept on upload (PUBLISHED_ARTIFACT_MAX_BYTES, default 20 MB). */
export const MAX_BUNDLE_BYTES = maxBundleBytes();

export { isSafeRelativePath, maxMediaBundleBytes, maxMediaFileBytes } from "./publish-dir";

/** In-flight upload temp files (see streamFileIntoBundle) are not part of the bundle. */
function isTempUpload(relPath: string): boolean {
  return isUploadTempName(relPath.split(/[\\/]/).pop() || "");
}

export type BundleFile = {
  path: string; // relative, forward-slash normalized
  size: number;
};

/** Absolute path to a bundle's directory on disk. May not exist. */
export function bundleDir(shortCode: string): string {
  return join(PUBLISHED_BUNDLES_ROOT, shortCode);
}

/**
 * Resolve a request path inside a bundle and verify the resolved path is
 * still under the bundle root. Throws on traversal attempts.
 *
 * Returns the absolute on-disk path. Caller still has to check existence
 * (e.g. via statSync) because we may resolve to a missing file.
 */
export function resolveBundlePath(shortCode: string, relPath: string): string {
  const root = bundleDir(shortCode);
  // resolve() handles backslashes, "..", "//" collapsing, etc.
  const target = resolve(root, relPath);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error("Path traversal blocked");
  }
  return target;
}

/** True if the requested path is a regular file inside the bundle. */
export function bundleFileExists(shortCode: string, relPath: string): boolean {
  if (isTempUpload(relPath)) return false;
  try {
    const abs = resolveBundlePath(shortCode, relPath);
    if (!existsSync(abs)) return false;
    return statSync(abs).isFile();
  } catch {
    return false;
  }
}

/** Read a single file from a bundle as a Buffer. */
export function readBundleFile(shortCode: string, relPath: string): Buffer {
  const abs = resolveBundlePath(shortCode, relPath);
  return readFileSync(abs);
}

/** Open a bundle file once, so its size and its bytes come from the same file even if it's replaced meanwhile. */
export function openBundleFile(shortCode: string, relPath: string): { fd: number; size: number } {
  const fd = openSync(resolveBundlePath(shortCode, relPath), "r");
  try {
    return { fd, size: fstatSync(fd).size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Stream bytes [start, end] (inclusive) from an fd from openBundleFile; the stream closes the fd. Empty when end < start. */
export function streamBundleFd(fd: number, start: number, end: number): ReadableStream<Uint8Array> {
  if (end < start) {
    closeSync(fd);
    return new ReadableStream({ start: (c) => c.close() });
  }
  return Readable.toWeb(createReadStream("", { fd, start, end, autoClose: true })) as ReadableStream<Uint8Array>;
}

/**
 * Write a single file into a bundle. Creates intermediate directories.
 * Used by the API and by the migration path.
 */
export function writeBundleFile(
  shortCode: string,
  relPath: string,
  content: Buffer | string,
): number {
  const abs = resolveBundlePath(shortCode, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  const buf = Buffer.isBuffer(content)
    ? content
    : Buffer.from(content, "utf-8");
  writeFileSync(abs, buf);
  return buf.length;
}

/**
 * Walk a bundle directory and return every file with its relative path
 * and size. Directories themselves aren't returned. Sorted by path for
 * stable output.
 */
export function listBundleFiles(shortCode: string): BundleFile[] {
  const root = bundleDir(shortCode);
  if (!existsSync(root)) return [];
  const out: BundleFile[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && !isUploadTempName(entry.name)) {
        const rel = relative(root, abs).split(sep).join("/");
        out.push({ path: rel, size: statSync(abs).size });
      }
    }
  }
  walk(root);
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

/** Total bytes across all files in a bundle. */
export function bundleSize(shortCode: string): number {
  return listBundleFiles(shortCode).reduce((acc, f) => acc + f.size, 0);
}

/**
 * Remove a bundle directory entirely. Idempotent — succeeds if the dir
 * doesn't exist. Returns true on success, false on failure (so callers
 * can log a warning and still drop the DB row).
 */
export function deleteBundle(shortCode: string): boolean {
  const dir = bundleDir(shortCode);
  if (!existsSync(dir)) return true;
  try {
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Atomically replace a bundle's entire contents. Writes the new files to
 * a sibling .tmp directory and rename-swaps. If anything fails mid-write,
 * the original bundle stays intact.
 *
 * `files` is an iterable of [relPath, content] entries (or files on disk to
 * copy). The relative path is validated for traversal before any write happens.
 */
export function atomicReplaceBundle(
  shortCode: string,
  files: Iterable<BundleWrite>,
  maxBytes: number = MAX_BUNDLE_BYTES,
): { fileCount: number; totalBytes: number } {
  return atomicReplaceDir(bundleDir(shortCode), files, maxBytes);
}

/** Filename → Content-Type. Falls back to application/octet-stream. */
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

export function mimeForPath(p: string): string {
  return MIME[extname(p).toLowerCase()] || "application/octet-stream";
}

/**
 * Inject a <base href="..."> tag into an HTML document so relative URLs
 * resolve against the bundle root regardless of trailing-slash behavior.
 * Idempotent — won't add a second tag if one already exists.
 */
// Only active when framed: Ctrl/Cmd+R and F5 reload this frame instead of the
// whole app, and the parent can ask for the same. The message type must match
// FRAME_RELOAD_MESSAGE in published-links-core.
const FRAME_HELPER = `<script>(function(){if(window.parent===window)return;function r(){location.reload();}addEventListener("keydown",function(e){var k=e.key;if(k==="F5"||((e.ctrlKey||e.metaKey)&&!e.shiftKey&&!e.altKey&&(k==="r"||k==="R"))){e.preventDefault();r();}},true);addEventListener("message",function(e){if(e.source===window.parent&&e.data&&e.data.type==="agents:artifact-reload")r();});})();</script>`;

/** Add the framed-reload helper right after <head>, or at the top when there's none. */
export function injectFrameHelper(html: string): string {
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${FRAME_HELPER}`);
  return `${FRAME_HELPER}\n${html}`;
}

export function injectBaseHref(html: string, href: string): string {
  if (/<base\b/i.test(html)) return html;
  const tag = `<base href="${href.replace(/"/g, "&quot;")}">`;
  // Prefer slipping it just after <head ...>; fall back to <html ...>; fall
  // back to prepending.
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${tag}`);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(
      /<html[^>]*>/i,
      (m) => `${m}\n<head>${tag}</head>`,
    );
  }
  return `<!doctype html>\n<head>${tag}</head>\n${html}`;
}
