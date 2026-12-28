/**
 * Filesystem side of published artifact bundles, plus publishing a workspace
 * folder as a bundle without an upload.
 *
 * Pure on purpose (node:fs plus type imports): published-artifacts-storage.ts
 * binds it to DATA_DIR, lib/jobs/publish.ts binds it to the app's tables, and
 * tests run it against temp dirs.
 */
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import type Database from "better-sqlite3";

const MB = 1024 * 1024;

// ─── No-follow reads from directories a job controls ───
// (here rather than in their own module so this file stays importable by node's test runner)

const NOFOLLOW_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export class UnsafePathError extends Error {}

function inside(realRoot: string, real: string): boolean {
  return real === realRoot || real.startsWith(realRoot + sep);
}

/**
 * Open a regular file under `root` for reading. Refuses a symlinked final
 * component (O_NOFOLLOW), FIFOs and devices (O_NONBLOCK + fstat), and any
 * path whose resolved location is outside `root` or is not the inode that
 * was opened (a directory swapped for a symlink mid-check). Caller closes.
 * `followInside` accepts a symlink whose target is inside `root` (linked
 * repos have them) by opening its resolved path instead.
 */
export function openRegularInside(root: string, absPath: string, opts: { followInside?: boolean } = {}): { fd: number; size: number } {
  const realRoot = realpathSync(root);
  if (opts.followInside) {
    absPath = realpathSync(absPath);
    if (!inside(realRoot, absPath)) throw new UnsafePathError(`${absPath} resolves outside ${root}`);
  }
  let fd: number;
  try {
    fd = openSync(absPath, NOFOLLOW_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") throw new UnsafePathError(`${absPath} is a symlink`);
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new UnsafePathError(`${absPath} is not a regular file`);
    const real = realpathSync(absPath);
    if (!inside(realRoot, real)) throw new UnsafePathError(`${absPath} resolves outside ${root}`);
    const now = statSync(real);
    if (now.dev !== st.dev || now.ino !== st.ino) throw new UnsafePathError(`${absPath} changed while it was being opened`);
    return { fd, size: st.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Read a regular file under `root` (see openRegularInside), refusing files over maxBytes. */
export function readRegularInside(root: string, absPath: string, maxBytes: number, opts: { followInside?: boolean } = {}): Buffer {
  const { fd, size } = openRegularInside(root, absPath, opts);
  try {
    if (size > maxBytes) throw new UnsafePathError(`${absPath} is ${size} bytes (cap ${maxBytes})`);
    const buf = Buffer.alloc(size);
    let off = 0;
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return off === size ? buf : buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

/**
 * Copy a regular file under `root` to `dest` (a new file in a directory the
 * caller owns) from the opened descriptor. Returns the bytes copied; throws
 * past maxBytes.
 */
export function copyRegularInside(root: string, absPath: string, dest: string, maxBytes: number): number {
  const { fd, size } = openRegularInside(root, absPath);
  let out: number | null = null;
  try {
    if (size > maxBytes) throw new UnsafePathError(`${absPath} is ${size} bytes (cap ${maxBytes})`);
    out = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    const buf = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) throw new UnsafePathError(`${absPath} grew past ${maxBytes} bytes while copying`);
      let w = 0;
      while (w < n) w += writeSync(out, buf, w, n - w);
    }
    return total;
  } finally {
    closeSync(fd);
    if (out !== null) closeSync(out);
  }
}

/** Byte size from an env var ("250000000", "250MB", "1.5GB"), else the default. */
export function envBytes(name: string, fallback: number, env: Record<string, string | undefined> = process.env): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|k|mb|m|gb|g)?$/i.exec(raw);
  if (!m) return fallback;
  const unit = (m[2] || "b").toLowerCase();
  const mult = unit.startsWith("g") ? 1024 * MB : unit.startsWith("m") ? MB : unit.startsWith("k") ? 1024 : 1;
  const n = Math.floor(Number(m[1]) * mult);
  return n > 0 ? n : fallback;
}

/** Cap for normal publishes (uploads, thread artifacts). PUBLISHED_ARTIFACT_MAX_BYTES, default 20 MB. */
export function maxBundleBytes(env?: Record<string, string | undefined>): number {
  return envBytes("PUBLISHED_ARTIFACT_MAX_BYTES", 20 * MB, env);
}

/** Cap for media bundles published from a workspace. PUBLISHED_MEDIA_MAX_BYTES, default 250 MB. */
export function maxMediaBundleBytes(env?: Record<string, string | undefined>): number {
  return envBytes("PUBLISHED_MEDIA_MAX_BYTES", 250 * MB, env);
}

/**
 * Per-file cap inside a media bundle and for one streamed upload.
 * PUBLISHED_MEDIA_MAX_FILE_BYTES, default 95 MB (under Cloudflare's ~100 MB request body limit).
 */
export function maxMediaFileBytes(env?: Record<string, string | undefined>): number {
  return envBytes("PUBLISHED_MEDIA_MAX_FILE_BYTES", 95 * MB, env);
}

/** Filenames + directories never included in a bundle. */
export const IGNORED_NAMES = new Set([
  ".DS_Store",
  "Thumbs.db",
  ".git",
  ".gitignore",
  "node_modules",
  ".next",
  ".env",
  ".env.local",
]);

/** Reject leading slash, drive letter, "..", control chars, or ignored names. */
export function isSafeRelativePath(p: string): boolean {
  if (!p) return false;
  if (p.startsWith("/") || p.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(p)) return false;
  const parts = p.replace(/\\/g, "/").split("/");
  for (const seg of parts) {
    if (!seg || seg === "." || seg === "..") return false;
    if (IGNORED_NAMES.has(seg)) return false;
    if (isUploadTempName(seg)) return false;
    if (/[\x00-\x1f]/.test(seg)) return false;
  }
  return true;
}

/**
 * A bundle file: inline content, or a file on disk to copy. With sourceRoot the
 * source is in a directory someone else controls (a job's workspace): it is
 * re-checked and copied from an O_NOFOLLOW descriptor at copy time.
 */
export type BundleWrite = { path: string; content: Buffer | string } | { path: string; sourcePath: string; sourceRoot?: string };

/**
 * Atomically replace a directory's contents: write into a sibling tmp dir,
 * then rename-swap. On any failure the live directory stays as it was.
 */
export function atomicReplaceDir(
  finalDir: string,
  files: Iterable<BundleWrite>,
  maxBytes: number,
  ops: { rename: (from: string, to: string) => void } = { rename: renameSync },
): { fileCount: number; totalBytes: number } {
  const tmpDir = `${finalDir}.tmp-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const prevDir = `${finalDir}.prev-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const list = [...files];
  for (const f of list) {
    if (!isSafeRelativePath(f.path)) throw new Error(`Invalid bundle path: ${f.path}`);
  }
  mkdirSync(tmpDir, { recursive: true });
  let fileCount = 0;
  let totalBytes = 0;
  try {
    for (const f of list) {
      const abs = join(tmpDir, f.path);
      mkdirSync(dirname(abs), { recursive: true });
      if ("sourcePath" in f && f.sourceRoot) {
        totalBytes += copyRegularInside(f.sourceRoot, f.sourcePath, abs, maxBytes - totalBytes);
      } else if ("sourcePath" in f) {
        totalBytes += statSync(f.sourcePath).size;
        if (totalBytes > maxBytes) throw new Error(`Bundle exceeds ${maxBytes} bytes (${totalBytes} so far)`);
        copyFileSync(f.sourcePath, abs);
      } else {
        const buf = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, "utf-8");
        totalBytes += buf.length;
        if (totalBytes > maxBytes) throw new Error(`Bundle exceeds ${maxBytes} bytes (${totalBytes} so far)`);
        writeFileSync(abs, buf);
      }
      fileCount++;
    }
    const hadLive = existsSync(finalDir);
    if (hadLive) ops.rename(finalDir, prevDir);
    try {
      ops.rename(tmpDir, finalDir);
    } catch (err) {
      if (hadLive) renameSync(prevDir, finalDir);
      throw err;
    }
    if (hadLive) {
      try { rmSync(prevDir, { recursive: true, force: true }); } catch { /* leak ok */ }
    }
    return { fileCount, totalBytes };
  } catch (err) {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
    throw err;
  }
}

export type PublishFile = { path: string; sourcePath: string; size: number; sourceRoot: string };

/**
 * Regular files under `dir` (inside `root`), bundle-relative. Symlinks and
 * anything resolving outside the root are skipped; caps are checked up front.
 */
export function collectPublishFiles(
  root: string,
  dir: string,
  caps: { maxBytes: number; maxFileBytes: number; maxFiles?: number },
): PublishFile[] {
  const realRoot = realpathSync(root);
  const cleaned = dir.trim().replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!cleaned || !isSafeRelativePath(cleaned)) throw new Error(`invalid folder "${dir}"`);
  const start = resolve(realRoot, cleaned);
  if (!existsSync(start)) throw new Error(`folder ${cleaned} does not exist`);
  const realStart = realpathSync(start);
  if (realStart !== realRoot && !realStart.startsWith(realRoot + sep)) throw new Error(`folder ${cleaned} is outside the workspace`);
  if (!statSync(realStart).isDirectory()) throw new Error(`${cleaned} is not a folder`);
  const maxFiles = caps.maxFiles ?? 2000;
  const out: PublishFile[] = [];
  let total = 0;
  const walk = (abs: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (IGNORED_NAMES.has(entry.name) || entry.name.endsWith(".tmp") || /\.tmp\./.test(entry.name)) continue;
      const p = join(abs, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(p);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(realStart, p).split(sep).join("/");
      if (!isSafeRelativePath(rel)) continue;
      const st = lstatSync(p);
      if (!st.isFile()) continue;
      const size = st.size;
      if (size > caps.maxFileBytes) throw new Error(`${cleaned}/${rel} is ${size} bytes (per-file cap ${caps.maxFileBytes})`);
      total += size;
      if (total > caps.maxBytes) throw new Error(`${cleaned} exceeds the bundle cap of ${caps.maxBytes} bytes`);
      out.push({ path: rel, sourcePath: p, size, sourceRoot: realStart });
      if (out.length > maxFiles) throw new Error(`${cleaned} has more than ${maxFiles} files`);
    }
  };
  walk(realStart);
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

// ─── Workspace → bundle mapping ───

/** Which bundle a workspace folder was published to, so later runs update the same short code. */
export function ensureWorkspacePublicationsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_publications (
      workspace_id TEXT NOT NULL,
      dir TEXT NOT NULL,
      short_code TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, dir)
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_publications_code ON workspace_publications(short_code);
  `);
}

export function getWorkspacePublication(db: Database.Database, workspaceId: string, dir: string): string | null {
  const row = db
    .prepare("SELECT short_code FROM workspace_publications WHERE workspace_id = ? AND dir = ?")
    .get(workspaceId, dir) as { short_code: string } | undefined;
  return row?.short_code ?? null;
}

/** Whether a published bundle was built from a workspace folder (by a job) rather than uploaded. */
export function isWorkspacePublication(db: Database.Database, shortCode: string): boolean {
  return !!db.prepare("SELECT 1 FROM workspace_publications WHERE short_code = ? LIMIT 1").get(shortCode);
}

export function setWorkspacePublication(db: Database.Database, workspaceId: string, dir: string, shortCode: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO workspace_publications (workspace_id, dir, short_code, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, dir) DO UPDATE SET short_code = excluded.short_code, updated_at = excluded.updated_at`,
  ).run(workspaceId, dir, shortCode, now, now);
}

/** The published_artifacts operations publishing needs (lib/db in the app, fakes in tests). */
export type PublishedRows = {
  get(code: string): { short_code: string; visibility: string } | null;
  create(data: { title: string; rootPath: string; visibility: "public" | "private"; sourceThreadId: string | null; createdBy: number }): { short_code: string };
  update(code: string, patch: { title?: string; rootPath?: string; fileCount: number; totalBytes: number }): void;
  remove(code: string): void;
  bundleDir(code: string): string;
};

export type PublishDirOptions = {
  workspaceId: string;
  workspaceRoot: string;
  /** Workspace-relative folder, e.g. "artifacts/review". */
  dir: string;
  title: string;
  rootPath?: string;
  /** Only used when the bundle is created; an existing bundle keeps its visibility. */
  visibility?: "public" | "private";
  createdBy: number;
  threadId?: string | null;
  maxBytes: number;
  maxFileBytes: number;
};

export type PublishDirOutcome = {
  shortCode: string;
  url: string;
  created: boolean;
  visibility: string;
  fileCount: number;
  totalBytes: number;
  files: string[];
};

/**
 * Copy a workspace folder into a published bundle: the same short code as the
 * last publish of this workspace folder when that bundle still exists, else a
 * new private one.
 */
export function publishWorkspaceDir(db: Database.Database, rows: PublishedRows, opts: PublishDirOptions): PublishDirOutcome {
  const dir = opts.dir.trim().replace(/^\.\/+/, "").replace(/\/+$/, "");
  const files = collectPublishFiles(opts.workspaceRoot, dir, { maxBytes: opts.maxBytes, maxFileBytes: opts.maxFileBytes });
  const rootPath = opts.rootPath ?? "index.html";
  if (!files.some((f) => f.path === rootPath)) throw new Error(`${dir} has no ${rootPath}`);

  const knownCode = getWorkspacePublication(db, opts.workspaceId, dir);
  const existing = knownCode ? rows.get(knownCode) : null;
  const created = !existing;
  const code = existing ? existing.short_code : rows.create({
    title: opts.title,
    rootPath,
    visibility: opts.visibility ?? "private",
    sourceThreadId: opts.threadId ?? null,
    createdBy: opts.createdBy,
  }).short_code;
  try {
    const written = atomicReplaceDir(rows.bundleDir(code), files.map((f) => ({ path: f.path, sourcePath: f.sourcePath, sourceRoot: f.sourceRoot })), opts.maxBytes);
    rows.update(code, { title: opts.title, rootPath, fileCount: written.fileCount, totalBytes: written.totalBytes });
    setWorkspacePublication(db, opts.workspaceId, dir, code);
    const row = rows.get(code);
    return {
      shortCode: code,
      url: `/artifacts/${code}`,
      created,
      visibility: row?.visibility ?? opts.visibility ?? "private",
      fileCount: written.fileCount,
      totalBytes: written.totalBytes,
      files: files.map((f) => f.path),
    };
  } catch (error) {
    if (created) rows.remove(code);
    throw error;
  }
}

// ─── Streaming one file into a live bundle ───

export class BundleUploadError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const UPLOAD_TEMP_RE = /^\.upload-[0-9a-f]{16}\.tmp$/;

/** In-flight upload temp files: never listed, served, or counted. */
export function isUploadTempName(name: string): boolean {
  return UPLOAD_TEMP_RE.test(name);
}

const STALE_UPLOAD_MS = 60 * 60 * 1000;

/** Remove upload temp files older than an hour (left by a crash or restart mid-upload). */
function sweepStaleUploads(realRoot: string, now = Date.now()): void {
  const walk = (abs: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const p = join(abs, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && isUploadTempName(entry.name)) {
        try {
          if (now - statSync(p).mtimeMs > STALE_UPLOAD_MS) rmSync(p, { force: true });
        } catch { /* raced with its own upload finishing */ }
      }
    }
  };
  walk(realRoot);
}

/** File count and bytes under a bundle dir, skipping upload temp files and (optionally) one relative path. */
export function bundleDirTotals(root: string, skipRel?: string): { fileCount: number; totalBytes: number } {
  let fileCount = 0;
  let totalBytes = 0;
  if (!existsSync(root)) return { fileCount, totalBytes };
  const walk = (abs: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const p = join(abs, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && !isUploadTempName(entry.name)) {
        if (skipRel && relative(root, p).split(sep).join("/") === skipRel) continue;
        fileCount++;
        totalBytes += statSync(p).size;
      }
    }
  };
  walk(root);
  return { fileCount, totalBytes };
}

function normalizeBundlePath(relPath: string): string {
  const p = relPath.replace(/\\/g, "/");
  if (!isSafeRelativePath(p)) throw new BundleUploadError(`Invalid bundle path: ${relPath}`, 400);
  return p;
}

function realBundleRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    throw new BundleUploadError("Bundle directory missing", 404);
  }
}

/** Remove now-empty directories from dir up to (not including) realRoot. */
function pruneEmptyDirs(realRoot: string, dir: string): void {
  for (; dir !== realRoot && inside(realRoot, dir); dir = dirname(dir)) {
    try {
      if (readdirSync(dir).length > 0) break;
      rmdirSync(dir);
    } catch {
      break;
    }
  }
}

/** Create (or walk) the parent directories of relPath under realRoot without following symlinks. */
function ensureParentInside(realRoot: string, relPath: string): string {
  let cur = realRoot;
  for (const seg of relPath.split("/").slice(0, -1)) {
    cur = join(cur, seg);
    try {
      mkdirSync(cur);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!lstatSync(cur).isDirectory()) throw new BundleUploadError(`${relPath}: a parent is not a directory`, 409);
  }
  if (!inside(realRoot, realpathSync(cur))) throw new BundleUploadError(`${relPath} resolves outside the bundle`, 400);
  return cur;
}

/** Size of the existing regular file at abs, 0 when absent; refuses symlinks, directories, and devices. */
function existingFileSize(abs: string, relPath: string): number {
  let st;
  try {
    st = lstatSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  if (!st.isFile()) throw new BundleUploadError(`${relPath} exists and is not a regular file`, 409);
  return st.size;
}

export type StreamUploadOptions = {
  /** Bundle directory (must exist). */
  root: string;
  relPath: string;
  body: AsyncIterable<Uint8Array> | null;
  /** Declared Content-Length, checked against the caps before any byte is written and against the bytes received. */
  contentLength?: number | null;
  maxFileBytes: number;
  maxBundleBytes: number;
  signal?: AbortSignal;
};

/**
 * Stream a request body into one bundle file: written to a temp file next to
 * the target and renamed into place, so readers see the old file or the new
 * one, never a partial. The temp file is removed on overflow, error, or abort.
 */
export async function streamFileIntoBundle(opts: StreamUploadOptions): Promise<{ path: string; size: number; replaced: boolean; fileCount: number; totalBytes: number }> {
  const relPath = normalizeBundlePath(opts.relPath);
  const realRoot = realBundleRoot(opts.root);
  sweepStaleUploads(realRoot);
  const others = bundleDirTotals(realRoot, relPath).totalBytes;
  const headroom = opts.maxBundleBytes - others;
  const fileCapMsg = (n: number) => `${relPath} is ${n} bytes (per-file cap ${opts.maxFileBytes})`;
  const bundleCapMsg = (n: number) => `${relPath} (${n} bytes) would push the bundle past its cap of ${opts.maxBundleBytes} bytes`;
  const declared = opts.contentLength ?? null;
  if (declared !== null && declared > opts.maxFileBytes) throw new BundleUploadError(fileCapMsg(declared), 413);
  if (declared !== null && declared > headroom) throw new BundleUploadError(bundleCapMsg(declared), 413);

  const parent = ensureParentInside(realRoot, relPath);
  const target = join(parent, relPath.split("/").pop()!);
  existingFileSize(target, relPath);
  const tmp = join(parent, `.upload-${randomBytes(8).toString("hex")}.tmp`);
  const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  let closed = false;
  let size = 0;
  try {
    if (opts.body) {
      for await (const chunk of opts.body) {
        if (opts.signal?.aborted) throw new BundleUploadError("Upload aborted", 400);
        size += chunk.byteLength;
        if (size > opts.maxFileBytes) throw new BundleUploadError(fileCapMsg(size), 413);
        if (size > headroom) throw new BundleUploadError(bundleCapMsg(size), 413);
        let off = 0;
        while (off < chunk.byteLength) off += (await fh.write(chunk, off, chunk.byteLength - off)).bytesWritten;
      }
    }
    if (opts.signal?.aborted) throw new BundleUploadError("Upload aborted", 400);
    if (declared !== null && size !== declared) throw new BundleUploadError(`Body was ${size} bytes, Content-Length said ${declared}`, 400);
    await fh.close();
    closed = true;
    // Another upload may have landed while this one streamed.
    if (bundleDirTotals(realRoot, relPath).totalBytes + size > opts.maxBundleBytes) throw new BundleUploadError(bundleCapMsg(size), 413);
    existingFileSize(target, relPath);
    const replaced = existsSync(target);
    try {
      renameSync(tmp, target);
    } catch (error) {
      // A bundle replace or delete swapped the directory out mid-upload.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new BundleUploadError("The bundle changed during the upload; retry", 409);
      throw error;
    }
    return { path: relPath, size, replaced, ...bundleDirTotals(realRoot) };
  } catch (error) {
    if (!closed) await fh.close().catch(() => {});
    rmSync(tmp, { force: true });
    pruneEmptyDirs(realRoot, parent);
    throw error;
  }
}

/** Remove one file from a bundle (and any directories it leaves empty). */
export function deleteFileFromBundle(root: string, relPathInput: string): { path: string; fileCount: number; totalBytes: number } {
  const relPath = normalizeBundlePath(relPathInput);
  const realRoot = realBundleRoot(root);
  const target = join(realRoot, relPath);
  let st;
  try {
    st = lstatSync(target);
  } catch {
    throw new BundleUploadError(`${relPath} not in bundle`, 404);
  }
  if (!st.isFile()) throw new BundleUploadError(`${relPath} is not a regular file`, 409);
  if (!inside(realRoot, realpathSync(dirname(target)))) throw new BundleUploadError(`${relPath} resolves outside the bundle`, 400);
  rmSync(target);
  pruneEmptyDirs(realRoot, dirname(target));
  return { path: relPath, ...bundleDirTotals(realRoot) };
}

/** What the per-file upload route needs from the app (lib/db + lib/api-auth there, fakes in tests). */
export type BundleFileRouteDeps = {
  sameOrigin(request: Request): boolean;
  getSession(request: Request): Promise<{ userId?: number; role: string; capabilities?: string[] } | null>;
  getRow(code: string): { root_path: string; created_by?: number | null; visibility?: string } | null;
  requirePublish?(session: { userId?: number; role: string; capabilities?: string[] }): Response | null;
  requireRowWrite?(
    session: { userId?: number; role: string; capabilities?: string[] },
    row: { root_path: string; created_by?: number | null; visibility?: string },
  ): Response | null;
  bundleDir(code: string): string;
  /** Persist file_count/total_bytes; returns the response body for the row, or null if the row is gone. */
  saveTotals(code: string, totals: { fileCount: number; totalBytes: number }): Record<string, unknown> | null;
  maxFileBytes: number;
  maxBundleBytes: number;
};

/** PUT (raw body → one file) and DELETE for /api/published-artifacts/<code>/files/<path>. */
export async function handleBundleFileRequest(request: Request, code: string, segments: string[], deps: BundleFileRouteDeps): Promise<Response> {
  if (!deps.sameOrigin(request)) return Response.json({ error: "Cross-site request rejected" }, { status: 403 });
  const session = await deps.getSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const publishDenied = deps.requirePublish
    ? deps.requirePublish(session)
    : session.role === "admin"
      ? null
      : Response.json({ error: "Admin access required" }, { status: 403 });
  if (publishDenied) return publishDenied;
  const row = deps.getRow(code);
  if (!row) return Response.json({ error: "Not found" }, { status: 404 });
  const writeDenied = deps.requireRowWrite ? deps.requireRowWrite(session, row) : null;
  if (writeDenied) return writeDenied;
  const relPath = segments.join("/");
  try {
    if (request.method === "DELETE") {
      if (relPath === row.root_path) return Response.json({ error: `${relPath} is the bundle root; change rootPath first` }, { status: 400 });
      const result = deleteFileFromBundle(deps.bundleDir(code), relPath);
      const saved = deps.saveTotals(code, result);
      if (!saved) return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json({ ...saved, deleted: result.path });
    }
    const lengthHeader = request.headers.get("content-length");
    const contentLength = lengthHeader !== null && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
    const body = request.body as AsyncIterable<Uint8Array> | null;
    const result = await streamFileIntoBundle({
      root: deps.bundleDir(code),
      relPath,
      body,
      contentLength,
      maxFileBytes: deps.maxFileBytes,
      maxBundleBytes: deps.maxBundleBytes,
      signal: request.signal,
    });
    const saved = deps.saveTotals(code, result);
    if (!saved) return Response.json({ error: "Artifact was deleted during the upload" }, { status: 404 });
    return Response.json({ ...saved, file: { path: result.path, size: result.size, replaced: result.replaced } });
  } catch (error) {
    if (error instanceof BundleUploadError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
