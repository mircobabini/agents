/**
 * Project folders: one folder per piece of work inside a workspace, so the
 * file browser can follow what a chat is working on.
 *
 * A project folder is a direct child of one of the workspace's project roots:
 * `projects/<name>/` by default. A workspace can name other roots in
 * `meta.projectFolders` (["projects", "content/posts"]) or turn the idea off
 * with []. Pure (no node imports) so the pane and the API share the rules.
 */

export const DEFAULT_PROJECT_FOLDERS = ["projects"];
export const MAX_PROJECT_FOLDERS = 10;

// Control characters (newlines, NUL, …) never belong in a project path.
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A safe workspace-relative folder: no leading slash, no `..` or `.` segments, no dot-folders, no control characters. */
export function isProjectFolderPath(p: unknown): p is string {
  if (typeof p !== "string") return false;
  const trimmed = p.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.length > 200 || trimmed.startsWith("/") || trimmed.includes("\\") || CONTROL.test(trimmed)) return false;
  return trimmed.split("/").every((seg) => !!seg && seg !== "." && seg !== ".." && !seg.startsWith("."));
}

/** Validate an admin-submitted list; throws with a message the settings form can show. */
export function normalizeProjectFolders(input: unknown): string[] {
  if (!Array.isArray(input)) throw new Error("projectFolders must be a list of folders");
  const out: string[] = [];
  for (const raw of input) {
    if (!isProjectFolderPath(raw)) throw new Error(`Not a workspace folder: ${String(raw).slice(0, 60)}`);
    const p = raw.trim().replace(/\/+$/, "");
    if (!out.includes(p)) out.push(p);
  }
  if (out.length > MAX_PROJECT_FOLDERS) throw new Error(`At most ${MAX_PROJECT_FOLDERS} project folders`);
  return out;
}

function metaObject(meta: unknown): Record<string, unknown> {
  if (!meta) return {};
  if (typeof meta === "object") return meta as Record<string, unknown>;
  try { const v = JSON.parse(String(meta)); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

/** The workspace's project roots: `meta.projectFolders` when set (possibly empty), else the default. */
export function projectFoldersOf(meta: unknown): string[] {
  const raw = metaObject(meta).projectFolders;
  if (!Array.isArray(raw)) return DEFAULT_PROJECT_FOLDERS;
  return raw.filter(isProjectFolderPath).map((p) => p.trim().replace(/\/+$/, ""));
}

/**
 * The project folder a workspace-relative file sits in ("projects/launch/post.md" → "projects/launch"),
 * or null. The file must be inside the folder, so a file directly under a root ("projects/README.md")
 * isn't mistaken for one; callers still check the folder exists on disk.
 */
export function projectDirOf(path: string, folders: string[]): string | null {
  const clean = path.replace(/^\/+/, "");
  if (CONTROL.test(clean)) return null;
  for (const root of folders) {
    if (!clean.startsWith(`${root}/`)) continue;
    const [name, ...rest] = clean.slice(root.length + 1).split("/");
    if (name && !name.startsWith(".") && rest.some(Boolean)) return `${root}/${name}`;
  }
  return null;
}

/** Distinct project folders of some paths, first seen first. */
export function projectDirsOf(paths: string[], folders: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    const dir = projectDirOf(p, folders);
    if (dir && !out.includes(dir)) out.push(dir);
  }
  return out;
}
