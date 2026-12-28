import { isAbsolute, relative, resolve } from "node:path";

/**
 * Chat ids are used as folder names (uploads, long session messages), so a client-chosen id is
 * limited to letters, digits, underscores and dashes. Ids this app generates always qualify.
 */
export const THREAD_ID_RE = /^[\w-]{1,64}$/;

export function isValidThreadId(id: unknown): id is string {
  return typeof id === "string" && THREAD_ID_RE.test(id);
}

/** `<root>/<threadId>`, or null when the id isn't a plain id or the folder would land outside `root`. */
export function threadDirIn(root: string, threadId: unknown): string | null {
  if (!isValidThreadId(threadId)) return null;
  const base = resolve(root);
  const dir = resolve(base, threadId);
  const rel = relative(base, dir);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? dir : null;
}
