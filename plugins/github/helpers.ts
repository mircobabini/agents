/**
 * Shared helpers for the GitHub plugin.
 *
 * - Token resolution: GITHUB_TOKEN env var, then ~/.env fallback
 * - GitHub API fetch wrapper with auth + error handling
 * - URL parser for github.com URLs
 */

import { readFileSync } from "node:fs";

// ─── Token resolution ───

let envCache: string | null = null;

function readEnvFile(): string {
  if (envCache !== null) return envCache;
  try {
    envCache = readFileSync(
      process.env.ENV_FILE || `${process.env.HOME}/.env`,
      "utf-8",
    );
  } catch {
    envCache = "";
  }
  return envCache;
}

export function getToken(): string | null {
  // Check GITHUB_TOKEN env var first
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  // Fall back to ~/.env file
  const content = readEnvFile();
  const match = content.match(/^GITHUB_TOKEN=["']?(.+?)["']?\s*$/m);
  return match ? match[1] : null;
}

/** Get allowed owners list (if set), or null for unrestricted. */
export function getAllowedOwners(): Set<string> | null {
  const raw = process.env.GITHUB_ALLOWED_OWNERS;
  if (!raw) return null;
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** Check if an owner is allowed. Returns true if no restrictions or owner is in the list. */
export function isOwnerAllowed(owner: string): boolean {
  const allowed = getAllowedOwners();
  if (!allowed) return true;
  return allowed.has(owner.toLowerCase());
}

// ─── GitHub API wrapper ───

const GITHUB_API = "https://api.github.com";
const MAX_RESPONSE_CHARS = 15000;

export interface GitHubApiOptions {
  /** Accept header override */
  accept?: string;
  /** Return raw text instead of JSON */
  raw?: boolean;
}

export async function githubFetch(
  path: string,
  options: GitHubApiOptions = {},
): Promise<{ data?: any; error?: string; status?: number }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const token = getToken();
  const headers: Record<string, string> = {
    Accept: options.accept || "application/vnd.github+json",
    "User-Agent": "StrangerAgents-GitHub/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {
    const url = path.startsWith("http") ? path : `${GITHUB_API}${path}`;
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      if (response.status === 404) {
        return { error: "Not found (404). The resource may not exist or you may need a GITHUB_TOKEN for private repos.", status: 404 };
      }
      if (response.status === 403) {
        return { error: `Forbidden (403). ${body.includes("rate limit") ? "Rate limit exceeded." : "Check GITHUB_TOKEN permissions."}`, status: 403 };
      }
      return { error: `GitHub API error ${response.status}: ${body.substring(0, 300)}`, status: response.status };
    }

    if (options.raw) {
      const text = await response.text();
      return { data: text, status: response.status };
    }

    const data = await response.json();
    return { data, status: response.status };
  } catch (err) {
    return { error: `GitHub API request failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ─── URL parsing ───

export interface ParsedGitHubUrl {
  owner: string;
  repo: string;
  type: "repo" | "blob" | "tree" | "raw" | "pull" | "issue" | "unknown";
  ref?: string;
  path?: string;
  number?: number;
}

/**
 * Parse a GitHub URL into structured components.
 *
 * Handles:
 * - github.com/owner/repo
 * - github.com/owner/repo/blob/branch/path/to/file
 * - github.com/owner/repo/tree/branch/path/to/dir
 * - raw.githubusercontent.com/owner/repo/branch/path
 */
export function parseGitHubUrl(url: string): ParsedGitHubUrl | null {
  // Normalize
  let cleaned = url.trim();
  if (!cleaned.includes("github")) return null;

  // Handle raw.githubusercontent.com
  const rawMatch = cleaned.match(
    /raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)/,
  );
  if (rawMatch) {
    return {
      owner: rawMatch[1],
      repo: rawMatch[2],
      type: "raw",
      ref: rawMatch[3],
      path: rawMatch[4],
    };
  }

  // Handle github.com URLs
  const ghMatch = cleaned.match(
    /github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/(.*))?$/,
  );
  if (!ghMatch) return null;

  const owner = ghMatch[1];
  const repo = ghMatch[2];
  const rest = ghMatch[3] || "";

  if (!rest) {
    return { owner, repo, type: "repo" };
  }

  // pull/123 or issues/123
  const prMatch = rest.match(/^(pull|issues)\/(\d+)(?:\/.*)?$/);
  if (prMatch) {
    return {
      owner,
      repo,
      type: prMatch[1] === "pull" ? "pull" : "issue",
      number: parseInt(prMatch[2], 10),
    };
  }

  // blob/ref/path or tree/ref/path
  const pathMatch = rest.match(/^(blob|tree)\/([^/]+)(?:\/(.*))?$/);
  if (pathMatch) {
    return {
      owner,
      repo,
      type: pathMatch[1] as "blob" | "tree",
      ref: pathMatch[2],
      path: pathMatch[3] || undefined,
    };
  }

  return { owner, repo, type: "unknown", path: rest };
}

// ─── Content helpers ───

/** Truncate content with a notice if too long. */
export function truncate(content: string, max: number = MAX_RESPONSE_CHARS): string {
  if (content.length <= max) return content;
  return content.substring(0, max) + `\n\n... (truncated — ${content.length} total characters)`;
}

/** Decode base64 content from GitHub API response. */
export function decodeContent(encoded: string): string {
  return Buffer.from(encoded, "base64").toString("utf-8");
}
