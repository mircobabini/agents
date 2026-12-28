/**
 * File inbox configuration and helpers.
 *
 * The file inbox is an admin-only file landing zone. When
 * STRANGER_AGENTS_FILE_INBOX_DIR is set, the dashboard surfaces a drag-and-drop
 * widget; uploads are written to the configured directory for external
 * processing or manual pickup.
 *
 * Files are inert on disk (nothing here executes them) and the upload route is
 * admin-gated, so we don't apply the chat-attachment extension blocklist. We do
 * harden against path traversal: only the sanitized basename is ever used, and
 * the resolved write path is asserted to stay inside the inbox directory.
 */

import { isAbsolute, resolve, join, basename } from "node:path";
import { existsSync, statSync, readdirSync } from "node:fs";
import { appConfig } from "@/config/app";

export const FILE_INBOX_MAX_FILE_SIZE = Math.max(1, appConfig.paths.fileInboxMaxMb) * 1024 * 1024;

export const FILE_INBOX_OVERSIZED_MESSAGE = `File is too large. The file inbox accepts files up to ${appConfig.paths.fileInboxMaxMb} MB.`;

export type FileInboxFile = {
  name: string;
  size: number;
  modified: string;
};

/** Whether the file inbox feature is configured (and therefore visible). */
export function isFileInboxEnabled(): boolean {
  return Boolean(appConfig.paths.fileInboxDir);
}

/**
 * Absolute path to the configured file inbox directory, or null when disabled.
 * Relative configured paths resolve against the app working directory.
 */
export function getFileInboxDir(): string | null {
  const dir = appConfig.paths.fileInboxDir;
  if (!dir) return null;
  return isAbsolute(dir) ? dir : resolve(process.cwd(), dir);
}

/**
 * Reduce an arbitrary client filename to a safe basename: drop any directory
 * components, keep [A-Za-z0-9._-] and spaces, collapse the rest to "_", and
 * never allow a leading dot (no hidden files) or an empty result.
 */
export function sanitizeFilename(raw: string): string {
  const base = basename(raw || "").trim();
  let safe = base.replace(/[^A-Za-z0-9._ -]+/g, "_").replace(/\s+/g, " ").trim();
  safe = safe.replace(/^\.+/, "");
  if (!safe) safe = "file";
  return safe.slice(0, 200);
}

/**
 * Resolve a non-colliding absolute write path inside the file inbox directory for
 * the given sanitized name. On collision, inserts " (2)", " (3)", … before the
 * extension. Returns both the path and the final on-disk name.
 *
 * Throws if the resolved path would escape the file inbox directory.
 */
export function resolveFileInboxTarget(dir: string, sanitizedName: string): { path: string; name: string } {
  const dot = sanitizedName.lastIndexOf(".");
  const stem = dot > 0 ? sanitizedName.slice(0, dot) : sanitizedName;
  const ext = dot > 0 ? sanitizedName.slice(dot) : "";

  let candidate = sanitizedName;
  let counter = 2;
  while (existsSync(join(dir, candidate))) {
    candidate = `${stem} (${counter})${ext}`;
    counter += 1;
  }

  const path = resolve(dir, candidate);
  const root = resolve(dir);
  if (path !== root && !path.startsWith(root + "/")) {
    throw new Error("Resolved path escapes the file inbox directory");
  }
  return { path, name: candidate };
}

/** List files in the file inbox directory, newest first. Returns [] when disabled or empty. */
export function listFileInboxFiles(): FileInboxFile[] {
  const dir = getFileInboxDir();
  if (!dir || !existsSync(dir)) return [];

  const entries: FileInboxFile[] = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue;
    try {
      const stat = statSync(join(dir, name));
      if (!stat.isFile()) continue;
      entries.push({ name, size: stat.size, modified: stat.mtime.toISOString() });
    } catch {
      // Skip entries we can't stat (race with deletion, permission, etc.).
    }
  }
  entries.sort((a, b) => b.modified.localeCompare(a.modified));
  return entries;
}

/** Count of files currently in the file inbox directory. */
export function countFileInboxFiles(): number {
  return listFileInboxFiles().length;
}
