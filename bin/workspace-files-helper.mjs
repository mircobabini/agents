#!/usr/bin/env node
/**
 * Workspace file ops run as another unix user, for workspaces whose herdr server
 * sets `runAs` + `fileHelper` in config/sessions.json. The app calls it as
 *
 *   sudo -n -u <runAs> <fileHelper> <op> <root> [path]
 *
 * ops: list | stat | read | raw | write. <root> must be listed (as its real path,
 * one per line) in /etc/stranger-agents/workspace-roots, a root-owned file no one
 * else can write; anything else is refused. Every path is resolved inside <root>
 * with symlinks resolved; anything that lands outside, or that has a component
 * starting with "." (dotfiles: .ssh, .bashrc, .claude, …), is refused for every op.
 * Install a root-owned copy (the service user must not be able to edit it) and
 * allow only that path in sudoers; see docs/sessions.md.
 *
 * Output: list/stat/write print JSON. read/raw print a JSON header line, then the
 * bytes. Errors print {"error": "..."} on stderr and exit non-zero.
 */
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, statSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const ROOTS_FILE = "/etc/stranger-agents/workspace-roots";

// Limits match lib/workspaces.ts (MAX_FILE_BYTES, RAW_MAX_BYTES); writes share the raw cap.
const READ_MAX = 1024 * 1024;
const RAW_MAX = 100 * 1024 * 1024;
const WRITE_MAX = RAW_MAX;
// The in-app listing's hidden names (LIST_IGNORE in lib/workspaces.ts) that dotfile hiding doesn't already cover.
const LIST_IGNORE = new Set(["node_modules", "__pycache__"]);

class HelperError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.exitCode = code;
  }
}

const inside = (p, root) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

// Inside the root, and no component below it starts with "." (dotfiles and dot-folders are off limits).
const allowedIn = (p, root) => inside(p, root) && (p === root || !relative(root, p).split(sep).some((c) => c.startsWith(".")));

// A file (and its folder) owned by `owner` that no one else can write.
function trustedFile(file, owner) {
  for (const p of [file, dirname(file)]) {
    let st;
    try { st = lstatSync(p); } catch { return false; }
    if (st.uid !== owner || (st.mode & 0o022) !== 0 || (p === file ? !st.isFile() : !st.isDirectory())) return false;
  }
  return true;
}

/**
 * Real paths of the allowed workspace roots. Tests (NODE_ENV=test, not under sudo) may
 * point WORKSPACE_FILES_HELPER_ROOTS at a file they own; sudo always sets SUDO_UID.
 */
function allowedRoots() {
  const testing = process.env.NODE_ENV === "test" && !process.env.SUDO_UID && process.env.WORKSPACE_FILES_HELPER_ROOTS;
  const file = testing ? process.env.WORKSPACE_FILES_HELPER_ROOTS : ROOTS_FILE;
  if (!trustedFile(file, testing ? process.getuid() : 0)) throw new HelperError(`${file} is missing, or not root-owned and writable by root only`, 2);
  const roots = new Set();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const p = line.trim();
    if (!p || p.startsWith("#") || !isAbsolute(p)) continue;
    try { roots.add(realpathSync(p)); } catch { /* missing folder */ }
  }
  return roots;
}

/** The real workspace root (which must be allowlisted) and the lexical target inside it. */
function confine(rootArg, rel = "") {
  if (typeof rootArg !== "string" || !isAbsolute(rootArg)) throw new HelperError("root must be an absolute path", 2);
  if (rel.includes("\0") || rootArg.includes("\0")) throw new HelperError("invalid path", 2);
  let root;
  try { root = realpathSync(rootArg); } catch { throw new HelperError("workspace folder is missing"); }
  if (!allowedRoots().has(root)) throw new HelperError("workspace folder isn't in the allowed roots", 2);
  if (root === "/" || !statSync(root).isDirectory()) throw new HelperError("root must be a folder", 2);
  const target = resolve(root, rel.replace(/^\/+/, ""));
  if (!inside(target, root)) throw new HelperError(`Path escapes workspace: ${rel}`, 2);
  if (!allowedIn(target, root)) throw new HelperError(`Dotfiles are off limits: ${rel}`, 2);
  return { root, target };
}

/** Real path of an existing path, refused when a symlink takes it out of the root or into a dotfile. */
function realInside(root, p, rel) {
  let real;
  try { real = realpathSync(p); } catch (err) { throw new HelperError(err.code === "ENOENT" ? `Not found: ${rel}` : `Can't open ${rel}`); }
  if (!inside(real, root)) throw new HelperError(`Path escapes workspace: ${rel}`, 2);
  if (!allowedIn(real, root)) throw new HelperError(`Dotfiles are off limits: ${rel}`, 2);
  return real;
}

// After open: the descriptor's own path must still be inside (no swap between check and open).
function checkFd(fd, root, rel) {
  let real = null;
  try { real = readlinkSync(`/proc/self/fd/${fd}`); } catch { /* no /proc: the realpath check stands */ }
  if (real !== null && !allowedIn(real, root)) { closeSync(fd); throw new HelperError(`Path escapes workspace: ${rel}`, 2); }
}

function openRead(root, target, rel) {
  const real = realInside(root, target, rel);
  // O_NONBLOCK: a FIFO can't stall the helper (no effect on regular files).
  const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  checkFd(fd, root, rel);
  const st = fstatSync(fd);
  if (!st.isFile()) { closeSync(fd); throw new HelperError(`Not a file: ${rel}`); }
  return { fd, size: st.size };
}

function readUpTo(fd, n) {
  const buf = Buffer.alloc(n);
  let off = 0;
  while (off < n) {
    const got = readSync(fd, buf, off, n - off, off);
    if (got <= 0) break;
    off += got;
  }
  return buf.subarray(0, off);
}

function list(root, target, rel) {
  const dir = realInside(root, target, rel);
  if (!statSync(dir).isDirectory()) throw new HelperError(`Not a folder: ${rel}`);
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith(".") && !LIST_IGNORE.has(e.name))
    .map((e) => {
      let size = null;
      let mtime = null;
      let isDir = e.isDirectory();
      try {
        // A symlink is only followed while it stays inside the workspace (and out of dotfiles).
        const p = join(dir, e.name);
        const real = e.isSymbolicLink() ? realpathSync(p) : p;
        if (allowedIn(real, root)) {
          const st = statSync(real);
          if (e.isSymbolicLink()) isDir = st.isDirectory();
          if (st.isFile()) size = st.size;
          mtime = st.mtimeMs;
        }
      } catch { /* unreadable or dangling */ }
      return { name: e.name, type: isDir ? "directory" : "file", size, mtime };
    })
    .sort((a, b) => (a.type !== b.type ? (a.type === "directory" ? -1 : 1) : a.name.localeCompare(b.name)));
}

function stat(root, target, rel) {
  const real = realInside(root, target, rel);
  const st = statSync(real);
  return { type: st.isDirectory() ? "directory" : st.isFile() ? "file" : "other", size: st.size, mtime: st.mtimeMs };
}

/** Header + bytes: up to READ_MAX for `read` (truncated past it), the whole file up to RAW_MAX for `raw`. */
function readBytes(root, target, rel, op) {
  const { fd, size } = openRead(root, target, rel);
  try {
    if (op === "raw" && size > RAW_MAX) throw new HelperError("File too large", 3);
    const max = op === "raw" ? RAW_MAX : READ_MAX;
    const bytes = readUpTo(fd, Math.min(size, max));
    return { header: { size, truncated: size > bytes.length }, bytes };
  } finally {
    try { closeSync(fd); } catch { /* closed */ }
  }
}

/** Create missing parent folders one at a time, each checked to be inside; then write without following a final symlink. */
function write(root, target, rel, data) {
  if (target === root) throw new HelperError("Missing path", 2);
  if (data.length > WRITE_MAX) throw new HelperError("File too large", 3);
  const parts = relative(root, target).split(sep);
  const name = parts.pop();
  let cur = root;
  for (const part of parts) {
    const next = join(cur, part);
    let exists = true;
    try { lstatSync(next); } catch { exists = false; }
    if (!exists) mkdirSync(next);
    cur = realInside(root, next, rel);
    if (!statSync(cur).isDirectory()) throw new HelperError(`Not a folder: ${rel}`);
  }
  let fd;
  try {
    // No O_TRUNC: nothing is cut until the descriptor is checked to be inside.
    fd = openSync(join(cur, name), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
  } catch (err) {
    throw new HelperError(err.code === "ELOOP" ? `Path is a symlink: ${rel}` : `Can't write ${rel}`);
  }
  checkFd(fd, root, rel);
  try {
    if (!fstatSync(fd).isFile()) throw new HelperError(`Not a file: ${rel}`);
    ftruncateSync(fd, 0);
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
  } finally {
    closeSync(fd);
  }
  return { ok: true, size: data.length };
}

function readStdin(max) {
  const chunks = [];
  let total = 0;
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    let n;
    try { n = readSync(0, buf, 0, buf.length, null); } catch (err) {
      if (err.code === "EAGAIN") continue;
      if (err.code === "EOF") break;
      throw err;
    }
    if (n <= 0) break;
    total += n;
    if (total > max) throw new HelperError("File too large", 3);
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks);
}

function main(argv) {
  const [op, rootArg, rel = ""] = argv;
  if (!["list", "stat", "read", "raw", "write"].includes(op)) throw new HelperError("usage: workspace-files-helper list|stat|read|raw|write <root> [path]", 2);
  const { root, target } = confine(rootArg, rel);
  if (op === "list") return process.stdout.write(JSON.stringify(list(root, target, rel)));
  if (op === "stat") return process.stdout.write(JSON.stringify(stat(root, target, rel)));
  if (op === "write") return process.stdout.write(JSON.stringify(write(root, target, rel, readStdin(WRITE_MAX))));
  const { header, bytes } = readBytes(root, target, rel, op);
  process.stdout.write(`${JSON.stringify(header)}\n`);
  process.stdout.write(bytes);
}

try {
  main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(JSON.stringify({ error: err instanceof HelperError ? err.message : `File operation failed (${err.code || "error"})` }));
  process.exitCode = err instanceof HelperError ? err.exitCode : 1;
}
