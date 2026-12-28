// Worker-owned state dirs and no-follow reads of files a job can write.
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";

const NOFOLLOW_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** mkdir -p with mode 700, then require a real directory owned by this user (not a symlink). */
export function ensurePrivateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${path} is not a real directory`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${path} is not owned by the worker user`);
  chmodSync(path, 0o700);
  return path;
}

/**
 * Open a regular file without following a symlink and without blocking on a FIFO.
 * Returns { fd, size }, or null when it doesn't exist; throws for anything else.
 */
export function openRegularNoFollow(path) {
  let fd;
  try {
    fd = openSync(path, NOFOLLOW_FLAGS);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    if (e.code === "ELOOP") throw new Error(`${path} is a symlink`);
    throw e;
  }
  const st = fstatSync(fd);
  if (!st.isFile()) {
    closeSync(fd);
    throw new Error(`${path} is not a regular file`);
  }
  return { fd, size: st.size };
}

/** Read up to maxBytes from a regular file at `offset` (no-follow). null when missing. */
export function readRegularNoFollow(path, { offset = 0, maxBytes }) {
  const f = openRegularNoFollow(path);
  if (!f) return null;
  try {
    const len = Math.max(0, Math.min(f.size - offset, maxBytes));
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = readSync(f.fd, buf, off, len - off, offset + off);
      if (n <= 0) break;
      off += n;
    }
    return { buf: buf.subarray(0, off), size: f.size };
  } finally {
    closeSync(f.fd);
  }
}
