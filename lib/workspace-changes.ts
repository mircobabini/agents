/**
 * What changed in a disk workspace, for the pane's default "Changed" view.
 *
 * - Git repos: uncommitted changes under the workspace root (`git status`),
 *   like an editor's source-control view.
 * - Everything else: files this chat wrote, from the per-thread version
 *   history, marked deleted when they're gone from disk.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { getDb } from "@/lib/db";
import { resolveWorkspacePath, type DbWorkspace } from "@/lib/workspaces";
import { assertWorkspaceLocal } from "@/lib/workspace-locality";

const run = promisify(execFile);

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed";
export type WorkspaceChange = { path: string; status: ChangeStatus; from?: string };
export type WorkspaceChanges = { mode: "git" | "chat"; files: WorkspaceChange[]; truncated: boolean };

/** Lists stop here; a huge diff isn't useful in a side pane. */
const MAX_FILES = 500;

/** Map a porcelain v1 XY code to one status. */
export function gitStatusOf(xy: string): ChangeStatus {
  if (xy === "??") return "added";
  // Worktree deletion wins: "AD" (staged add, then removed) isn't on disk.
  if (xy[1] === "D") return "deleted";
  if (xy[0] === "R" || xy[0] === "C") return "renamed";
  if (xy[0] === "A") return "added";
  if (xy[0] === "D") return "deleted";
  return "modified";
}

/**
 * Parse `git status --porcelain=v1 -z` output. Paths are repo-relative;
 * `prefix` (from `git rev-parse --show-prefix`) is stripped so results are
 * workspace-relative, and anything outside the workspace is dropped.
 */
export function parsePorcelain(out: string, prefix: string): WorkspaceChange[] {
  const parts = out.split("\0");
  const files: WorkspaceChange[] = [];
  const rel = (p: string) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : prefix ? null : p);
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const path = rel(entry.slice(3));
    const status = gitStatusOf(xy);
    // Renames and copies carry the original path as the next NUL field.
    const from = status === "renamed" ? rel(parts[++i] ?? "") : null;
    if (path === null || path === "") {
      // Moved out of the workspace: from here it was deleted.
      if (from) files.push({ path: from, status: "deleted" });
      continue;
    }
    if (status === "renamed" && !from) files.push({ path, status: "added" }); // moved in from outside
    else files.push(from ? { path, status, from } : { path, status });
  }
  return files;
}

async function gitChanges(root: string): Promise<WorkspaceChange[] | null> {
  let prefix: string;
  try {
    prefix = (await run("git", ["-C", root, "rev-parse", "--show-prefix"], { timeout: 5000 })).stdout.trim();
  } catch {
    return null; // not a git work tree
  }
  // A folder git ignores (say, a data dir inside the app checkout) isn't tracked by that repo.
  try {
    await run("git", ["-C", root, "check-ignore", "-q", "."], { timeout: 5000 });
    return null;
  } catch { /* exit 1: not ignored */ }
  try {
    const { stdout } = await run("git", ["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."], {
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return parsePorcelain(stdout, prefix);
  } catch (err) {
    console.error("[workspace-changes] git status failed", root, err instanceof Error ? err.message : err);
    throw new Error("Couldn't read this repo's changes (too many untracked files?)");
  }
}

function chatChanges(ws: DbWorkspace, threadId: string): WorkspaceChange[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT path, MIN(id) AS first_id
         FROM workspace_file_versions
        WHERE workspace_id = ? AND thread_id = ?
        GROUP BY path
        ORDER BY MAX(id) DESC`,
    )
    .all(ws.id, threadId) as Array<{ path: string; first_id: number }>;
  // A version written before this chat's first one means the file already existed.
  const earlier = db.prepare(
    `SELECT 1 FROM workspace_file_versions
      WHERE workspace_id = ? AND path = ? AND id < ? AND (thread_id IS NULL OR thread_id != ?)
      LIMIT 1`,
  );
  return rows.map((r) => {
    let onDisk = false;
    try { onDisk = existsSync(resolveWorkspacePath(ws, r.path)); } catch { onDisk = false; }
    const existedBefore = !!earlier.get(ws.id, r.path, r.first_id, threadId);
    const status: ChangeStatus = !onDisk ? "deleted" : existedBefore ? "modified" : "added";
    return { path: r.path, status };
  });
}

/**
 * Changes for a thread's workspace. `artifactsOnly` limits the list to
 * artifacts/ (non-admins can only read there).
 */
export async function listWorkspaceChanges(ws: DbWorkspace, threadId: string, opts: { artifactsOnly: boolean }): Promise<WorkspaceChanges> {
  // No git or disk check in a same-named folder on this machine.
  assertWorkspaceLocal(ws);
  const git = await gitChanges(ws.root_path);
  let files = git ?? chatChanges(ws, threadId);
  if (opts.artifactsOnly) files = files.filter((f) => f.path.startsWith("artifacts/"));
  const truncated = files.length > MAX_FILES;
  return { mode: git ? "git" : "chat", files: files.slice(0, MAX_FILES), truncated };
}
