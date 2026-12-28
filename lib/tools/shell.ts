/**
 * Shell tools — admin only.
 *
 * Built per-request via createShellTools({ workspace }): in a workspace
 * session, commands run with the workspace root as cwd, and explicit cwd
 * overrides are jailed inside the workspace.
 */
import { tool } from "ai";
import { z } from "zod";
import { runShellCommand } from "./helpers";
import { resolveWorkspacePath, touchWorkspace, type DbWorkspace } from "@/lib/workspaces";
import { workspaceLocalDiskBlock } from "@/lib/workspace-locality";

type ShellToolsOpts = { workspace?: DbWorkspace | null };

export function createShellTools(opts: ShellToolsOpts = {}) {
  const ws = opts.workspace ?? null;

  return {
    runCommand: tool({
      description: ws
        ? `Run a shell command inside the session workspace (cwd: ${ws.root_path}). Timeout: 60 seconds. Use for git, npm, system checks, etc.`
        : "Run a shell command. Default working directory is the configured data dir. Timeout: 60 seconds. Use for git, npm, system checks, etc.",
      inputSchema: z.object({
        command: z.string().describe("The shell command to run"),
        cwd: z
          .string()
          .optional()
          .describe(ws ? "Working directory relative to the workspace root (default: root)" : "Working directory (default: configured data dir)"),
      }),
      execute: async ({ command, cwd }) => {
        if (ws) {
          // Never fall back to a same-named folder on this machine.
          const block = workspaceLocalDiskBlock(ws);
          if (block) return { output: `Not run: ${block.message}.` };
          let resolvedCwd = ws.root_path;
          if (cwd) {
            try {
              resolvedCwd = resolveWorkspacePath(ws, cwd);
            } catch {
              return { output: `cwd not allowed (escapes workspace): ${cwd}` };
            }
          }
          touchWorkspace(ws.id);
          return { output: await runShellCommand(command, { cwd: resolvedCwd }) };
        }
        return { output: await runShellCommand(command, { cwd }) };
      },
    }),
  };
}

export const shellTools = createShellTools();
