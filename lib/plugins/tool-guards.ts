/**
 * Helpers for plugins that guard core file-writing tools (writeFile,
 * patchFile, updateArtifact, patchArtifact) from the `tools:register` filter.
 *
 * A guard sees the tool name and input before execution and may return an
 * `{ error }` payload to block the call; an optional `after` hook can inspect
 * the result (e.g. re-read a patched file) and append a warning.
 */

import { readFileSync } from "node:fs";
import { resolveWorkspacePath, type DbWorkspace } from "@/lib/workspaces";

export const FILE_WRITE_TOOLS = ["writeFile", "editFile", "updateArtifact", "patchFile", "patchArtifact"] as const;
export type FileWriteToolName = (typeof FILE_WRITE_TOOLS)[number];

export type FileWriteInput = {
  path?: string;
  content?: string;
  operations?: Array<{ search: string; replace: string }>;
};

export type FileWriteGuard = {
  /** Return an error string to block the call, or null to allow it. */
  before?: (tool: FileWriteToolName, input: FileWriteInput) => string | null;
  /** Return a warning string to attach to a successful result, or null. */
  after?: (tool: FileWriteToolName, input: FileWriteInput, result: unknown) => string | null;
};

type ExecutableTool = { execute?: (input: unknown, options?: unknown) => unknown };

export function guardFileWriteTools<T extends Record<string, unknown>>(tools: T, guard: FileWriteGuard): T {
  const out: Record<string, unknown> = { ...tools };
  for (const name of FILE_WRITE_TOOLS) {
    const original = tools[name] as ExecutableTool | undefined;
    if (!original?.execute) continue;
    const execute = original.execute;
    out[name] = {
      ...original,
      execute: async (input: unknown, options?: unknown) => {
        const args = (input || {}) as FileWriteInput;
        const blocked = guard.before?.(name, args);
        if (blocked) return { error: blocked };
        const result = await execute(input, options);
        if (!guard.after || !result || typeof result !== "object" || "error" in result) return result;
        const warning = guard.after(name, args, result);
        return warning ? { ...(result as Record<string, unknown>), warning } : result;
      },
    };
  }
  return out as T;
}

/** Read a workspace file's current content, or null if missing/unreadable. */
export function readWorkspaceText(ws: DbWorkspace | null | undefined, relPath: string): string | null {
  if (!ws) return null;
  try {
    return readFileSync(resolveWorkspacePath(ws, relPath), "utf-8");
  } catch {
    return null;
  }
}

/** Normalize a tool path to workspace-relative form (no leading slash or ./). */
export function normalizeToolPath(path: string | undefined): string {
  return (path || "").trim().replace(/^\.?\/+/, "");
}
