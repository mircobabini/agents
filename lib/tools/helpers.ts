/**
 * Shared helpers for Stranger Agents tool implementations.
 */
import { spawn } from "node:child_process";
import { appConfig } from "@/config/app";
import { scrubToolEnv } from "@/lib/tool-env";

export const DATA_DIR = appConfig.paths.dataDir;
export const CRIER_DIR = appConfig.paths.crierDir;
export const IDEAS_PATH = appConfig.paths.ideasPath || `${DATA_DIR}/IDEAS.md`;
const AUTOMEM_ENDPOINT = appConfig.memory.endpoint;

// Secret-scrubbed env for tool subprocesses (lib/tool-env.ts, twin of the
// gateway's env-scrub.js). Applies to every runShellCommand caller — the
// message/crier helpers don't read secrets from env.

const ALLOWED_READ_ROOTS = [DATA_DIR, "/var/www/vhosts/"].filter(Boolean);

export function isPathAllowed(filePath: string): boolean {
  const normalized = filePath.replace(/\/+/g, "/");
  if (normalized.includes("..")) return false;
  return ALLOWED_READ_ROOTS.some((root) => normalized.startsWith(root));
}

// --- AutoMem helpers ---

/** Auth for AutoMem and the scoped proxies. X-Agents-User (auto-recall only for now) lets a proxy log who recalled. */
export function autoMemAuthHeaders(apiKey: string, userEmail?: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, ...(userEmail ? { "X-Agents-User": userEmail } : {}) };
}

export async function autoMemFetch(path: string, options?: RequestInit) {
  const apiKey = appConfig.memory.apiKey;
  if (!apiKey) return null;

  const response = await fetch(`${AUTOMEM_ENDPOINT}${path}`, {
    ...options,
    headers: {
      ...autoMemAuthHeaders(apiKey),
      Accept: "application/json",
      "Content-Type": "application/json",
      ...options?.headers,
    },
    cache: "no-store",
  });

  if (!response.ok) return null;
  return response.json();
}

// --- Shell helpers ---

export function runShellCommand(
  command: string,
  options: { cwd?: string; timeout?: number } = {}
): Promise<string> {
  const { cwd = DATA_DIR, timeout = 60000 } = options;
  return new Promise((resolve) => {
    const proc = spawn("bash", ["-c", command], {
      cwd,
      env: scrubToolEnv() as unknown as NodeJS.ProcessEnv,
      timeout,
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    proc.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });

    proc.on("close", (code: number | null) => {
      let result = "";
      if (stdout) result += stdout;
      if (stderr) result += (result ? "\n\nSTDERR:\n" : "") + stderr;
      if (!result) result = `(no output, exit code ${code})`;
      if (result.length > 8000) {
        result = result.substring(0, 8000) + "\n\n... (truncated)";
      }
      resolve(code === 0 ? result : `Exit code ${code}:\n${result}`);
    });

    proc.on("error", (err: Error) => resolve(`Error: ${err.message}`));

    setTimeout(() => {
      proc.kill();
      resolve(`Command timed out after ${timeout / 1000} seconds.`);
    }, timeout);
  });
}
