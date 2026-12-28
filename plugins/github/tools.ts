/**
 * GitHub read-only tools for Stranger Agents.
 *
 * Seven tools for browsing and reading GitHub repositories:
 * - readGitHubUrl: Parse any GitHub URL and fetch its content (repos, files, PRs, issues)
 * - getGitHubRepo: Repository metadata
 * - getGitHubPR: Pull request metadata, diff, and review comments
 * - listGitHubTree: List files/directories at a path
 * - readGitHubFile: Fetch file contents
 * - getGitHubReadme: Convenience README fetcher
 * - searchGitHubRepo: Search filenames or content within a repo
 */

import { tool } from "ai";
import { z } from "zod";
import {
  githubFetch,
  parseGitHubUrl,
  isOwnerAllowed,
  truncate,
  decodeContent,
} from "./helpers";

// ─── readGitHubUrl ───

const readGitHubUrl = tool({
  description:
    "Parse any GitHub URL and fetch its content. Accepts repo pages, file blobs, directory trees, and raw URLs. This is the primary entry point when a user pastes a GitHub link.",
  inputSchema: z.object({
    url: z.string().describe("A GitHub URL (repo, blob, tree, or raw)"),
  }),
  execute: async ({ url }: { url: string }) => {
    const parsed = parseGitHubUrl(url);
    if (!parsed) {
      return { error: "Could not parse as a GitHub URL. Expected github.com/owner/repo/..." };
    }

    if (!isOwnerAllowed(parsed.owner)) {
      return { error: `Owner "${parsed.owner}" is not in the allowed owners list.` };
    }

    // Route to the appropriate handler based on URL type
    if (parsed.type === "repo") {
      // Fetch repo metadata
      const { data, error } = await githubFetch(`/repos/${parsed.owner}/${parsed.repo}`);
      if (error) return { error };
      return {
        type: "repo",
        name: data.full_name,
        description: data.description,
        language: data.language,
        default_branch: data.default_branch,
        stars: data.stargazers_count,
        topics: data.topics,
        url: data.html_url,
        private: data.private,
      };
    }

    if (parsed.type === "blob" || parsed.type === "raw") {
      // Fetch file contents
      const ref = parsed.ref || "HEAD";
      const path = parsed.path || "";
      const { data, error } = await githubFetch(
        `/repos/${parsed.owner}/${parsed.repo}/contents/${path}?ref=${ref}`,
      );
      if (error) return { error };

      if (data.type !== "file") {
        return { error: `Expected a file but got "${data.type}" at this path.` };
      }

      const content = decodeContent(data.content);
      return {
        type: "file",
        path: data.path,
        size: data.size,
        ref,
        content: truncate(content),
      };
    }

    if (parsed.type === "tree") {
      // List directory contents
      const ref = parsed.ref || "HEAD";
      const path = parsed.path || "";
      const { data, error } = await githubFetch(
        `/repos/${parsed.owner}/${parsed.repo}/contents/${path}?ref=${ref}`,
      );
      if (error) return { error };

      if (!Array.isArray(data)) {
        // Might be a single file at this path
        if (data.type === "file") {
          const content = decodeContent(data.content);
          return { type: "file", path: data.path, size: data.size, ref, content: truncate(content) };
        }
        return { error: "Unexpected response format for tree listing." };
      }

      const entries = data.map((item: any) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
        name: item.name,
        type: item.type,
        size: item.type === "file" ? item.size : undefined,
        path: item.path,
      }));

      return {
        type: "directory",
        path: path || "/",
        ref,
        count: entries.length,
        entries,
      };
    }

    if (parsed.type === "pull" && parsed.number) {
      // Fetch PR metadata + diff
      const { data, error } = await githubFetch(`/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}`);
      if (error) return { error };
      // Fetch the diff
      const { data: diff, error: diffError } = await githubFetch(
        `/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}`,
        { accept: "application/vnd.github.diff", raw: true },
      );
      return {
        type: "pull_request",
        number: data.number,
        title: data.title,
        state: data.state,
        author: data.user?.login,
        branch: data.head?.ref,
        base: data.base?.ref,
        additions: data.additions,
        deletions: data.deletions,
        changed_files: data.changed_files,
        body: data.body ? truncate(data.body, 3000) : null,
        url: data.html_url,
        diff: diffError ? `(diff unavailable: ${diffError})` : truncate(diff as string, 12000),
      };
    }

    if (parsed.type === "issue" && parsed.number) {
      // Fetch issue metadata
      const { data, error } = await githubFetch(`/repos/${parsed.owner}/${parsed.repo}/issues/${parsed.number}`);
      if (error) return { error };
      return {
        type: "issue",
        number: data.number,
        title: data.title,
        state: data.state,
        author: data.user?.login,
        labels: data.labels?.map((l: any) => l.name), // eslint-disable-line @typescript-eslint/no-explicit-any
        body: data.body ? truncate(data.body, 5000) : null,
        url: data.html_url,
        comments: data.comments,
      };
    }

    // Unknown type — try contents API as a fallback
    const { data, error } = await githubFetch(
      `/repos/${parsed.owner}/${parsed.repo}/contents/${parsed.path || ""}`,
    );
    if (error) return { error };

    if (Array.isArray(data)) {
      return {
        type: "directory",
        path: parsed.path || "/",
        count: data.length,
        entries: data.map((item: any) => ({ name: item.name, type: item.type, size: item.size })), // eslint-disable-line @typescript-eslint/no-explicit-any
      };
    }

    if (data.content) {
      return {
        type: "file",
        path: data.path,
        size: data.size,
        content: truncate(decodeContent(data.content)),
      };
    }

    return { type: "unknown", data };
  },
});

// ─── getGitHubRepo ───

const getGitHubRepo = tool({
  description:
    "Get repository metadata: description, default branch, language, topics, stars, visibility.",
  inputSchema: z.object({
    owner: z.string().describe("Repository owner (user or org)"),
    repo: z.string().describe("Repository name"),
  }),
  execute: async ({ owner, repo }: { owner: string; repo: string }) => {
    if (!isOwnerAllowed(owner)) {
      return { error: `Owner "${owner}" is not in the allowed owners list.` };
    }
    const { data, error } = await githubFetch(`/repos/${owner}/${repo}`);
    if (error) return { error };
    return {
      name: data.full_name,
      description: data.description,
      language: data.language,
      default_branch: data.default_branch,
      stars: data.stargazers_count,
      forks: data.forks_count,
      open_issues: data.open_issues_count,
      topics: data.topics,
      license: data.license?.spdx_id || null,
      private: data.private,
      created_at: data.created_at,
      updated_at: data.updated_at,
      url: data.html_url,
    };
  },
});

// ─── listGitHubTree ───

const listGitHubTree = tool({
  description:
    "List files and directories at a path within a repository. Supports recursive listing via the Git Trees API. Use for browsing repo structure.",
  inputSchema: z.object({
    owner: z.string().describe("Repository owner"),
    repo: z.string().describe("Repository name"),
    path: z.string().optional().default("").describe("Path within the repo (empty string for root)"),
    ref: z.string().optional().describe("Branch, tag, or commit SHA (defaults to repo default branch)"),
    recursive: z.boolean().optional().default(false).describe("If true, list the full tree recursively"),
  }),
  execute: async ({
    owner,
    repo,
    path,
    ref,
    recursive,
  }: {
    owner: string;
    repo: string;
    path?: string;
    ref?: string;
    recursive?: boolean;
  }) => {
    if (!isOwnerAllowed(owner)) {
      return { error: `Owner "${owner}" is not in the allowed owners list.` };
    }

    // For recursive listing, use the Git Trees API
    if (recursive) {
      // First resolve the ref to a tree SHA
      const refParam = ref || "HEAD";
      const { data: commitData, error: commitError } = await githubFetch(
        `/repos/${owner}/${repo}/commits/${refParam}`,
      );
      if (commitError) return { error: commitError };

      const treeSha = commitData.commit.tree.sha;
      const { data: treeData, error: treeError } = await githubFetch(
        `/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`,
      );
      if (treeError) return { error: treeError };

      let entries = treeData.tree as Array<{ path: string; type: string; size?: number }>;

      // Filter by path prefix if specified
      if (path) {
        const prefix = path.endsWith("/") ? path : path + "/";
        entries = entries.filter((e: { path: string }) => e.path.startsWith(prefix));
      }

      // Cap output
      const truncated = entries.length > 500;
      if (truncated) entries = entries.slice(0, 500);

      const formatted = entries.map((e: { path: string; type: string; size?: number }) => ({
        path: e.path,
        type: e.type === "blob" ? "file" : e.type === "tree" ? "dir" : e.type,
        size: e.size,
      }));

      return {
        ref: refParam,
        path: path || "/",
        count: formatted.length,
        truncated,
        entries: formatted,
      };
    }

    // Non-recursive: use Contents API
    const refQuery = ref ? `?ref=${ref}` : "";
    const { data, error } = await githubFetch(
      `/repos/${owner}/${repo}/contents/${path || ""}${refQuery}`,
    );
    if (error) return { error };

    if (!Array.isArray(data)) {
      return {
        note: "Path points to a single file, not a directory.",
        file: { name: data.name, path: data.path, size: data.size, type: data.type },
      };
    }

    const entries = data.map((item: any) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
      name: item.name,
      type: item.type,
      size: item.type === "file" ? item.size : undefined,
      path: item.path,
    }));

    return {
      ref: ref || "(default)",
      path: path || "/",
      count: entries.length,
      entries,
    };
  },
});

// ─── readGitHubFile ───

const readGitHubFile = tool({
  description:
    "Fetch the contents of a file from a GitHub repository. Returns the decoded text content. Large files are truncated.",
  inputSchema: z.object({
    owner: z.string().describe("Repository owner"),
    repo: z.string().describe("Repository name"),
    path: z.string().describe("File path within the repo"),
    ref: z.string().optional().describe("Branch, tag, or commit SHA (defaults to repo default branch)"),
    startLine: z.number().optional().describe("Start line (1-indexed) for partial reads"),
    endLine: z.number().optional().describe("End line (1-indexed) for partial reads"),
  }),
  execute: async ({
    owner,
    repo,
    path,
    ref,
    startLine,
    endLine,
  }: {
    owner: string;
    repo: string;
    path: string;
    ref?: string;
    startLine?: number;
    endLine?: number;
  }) => {
    if (!isOwnerAllowed(owner)) {
      return { error: `Owner "${owner}" is not in the allowed owners list.` };
    }

    const refQuery = ref ? `?ref=${ref}` : "";
    const { data, error } = await githubFetch(
      `/repos/${owner}/${repo}/contents/${path}${refQuery}`,
    );
    if (error) return { error };

    if (data.type !== "file") {
      return { error: `Path "${path}" is a ${data.type}, not a file. Use listGitHubTree for directories.` };
    }

    // For files > 1MB, GitHub doesn't return content inline — use the blob API
    let content: string;
    if (data.content) {
      content = decodeContent(data.content);
    } else if (data.git_url) {
      const { data: blobData, error: blobError } = await githubFetch(data.git_url);
      if (blobError) return { error: blobError };
      content = decodeContent(blobData.content);
    } else {
      return { error: "File content not available (may be too large)." };
    }

    // Apply line range if specified
    if (startLine || endLine) {
      const lines = content.split("\n");
      const start = Math.max(1, startLine || 1) - 1;
      const end = Math.min(lines.length, endLine || lines.length);
      const slice = lines.slice(start, end);
      return {
        path: data.path,
        size: data.size,
        ref: ref || "(default)",
        lines: `${start + 1}-${end} of ${lines.length}`,
        content: truncate(slice.join("\n")),
      };
    }

    return {
      path: data.path,
      size: data.size,
      ref: ref || "(default)",
      totalLines: content.split("\n").length,
      content: truncate(content),
    };
  },
});

// ─── getGitHubReadme ───

const getGitHubReadme = tool({
  description:
    "Fetch the README file from a GitHub repository. A quick way to understand what a project does.",
  inputSchema: z.object({
    owner: z.string().describe("Repository owner"),
    repo: z.string().describe("Repository name"),
    ref: z.string().optional().describe("Branch, tag, or commit SHA (defaults to repo default branch)"),
  }),
  execute: async ({ owner, repo, ref }: { owner: string; repo: string; ref?: string }) => {
    if (!isOwnerAllowed(owner)) {
      return { error: `Owner "${owner}" is not in the allowed owners list.` };
    }

    const refQuery = ref ? `?ref=${ref}` : "";
    const { data, error } = await githubFetch(
      `/repos/${owner}/${repo}/readme${refQuery}`,
    );
    if (error) return { error };

    const content = decodeContent(data.content);
    return {
      path: data.path,
      size: data.size,
      ref: ref || "(default)",
      content: truncate(content),
    };
  },
});

// ─── searchGitHubRepo ───

const searchGitHubRepo = tool({
  description:
    "Search for files or code within a GitHub repository. Uses the GitHub Code Search API. Good for finding where something is defined or used.",
  inputSchema: z.object({
    owner: z.string().describe("Repository owner"),
    repo: z.string().describe("Repository name"),
    query: z.string().describe("Search query (code content or filename pattern)"),
    filename: z.string().optional().describe("Filter by filename (e.g., 'package.json')"),
    extension: z.string().optional().describe("Filter by file extension (e.g., 'ts', 'py')"),
    path: z.string().optional().describe("Filter to files under this path prefix"),
  }),
  execute: async ({
    owner,
    repo,
    query,
    filename,
    extension,
    path,
  }: {
    owner: string;
    repo: string;
    query: string;
    filename?: string;
    extension?: string;
    path?: string;
  }) => {
    if (!isOwnerAllowed(owner)) {
      return { error: `Owner "${owner}" is not in the allowed owners list.` };
    }

    // Build the search query
    let q = `${query} repo:${owner}/${repo}`;
    if (filename) q += ` filename:${filename}`;
    if (extension) q += ` extension:${extension}`;
    if (path) q += ` path:${path}`;

    const encoded = encodeURIComponent(q);
    const { data, error } = await githubFetch(
      `/search/code?q=${encoded}&per_page=20`,
      { accept: "application/vnd.github.text-match+json" },
    );
    if (error) return { error };

    if (!data.items || data.items.length === 0) {
      return { found: 0, message: `No results for "${query}" in ${owner}/${repo}.` };
    }

    const results = data.items.map((item: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const result: Record<string, unknown> = {
        path: item.path,
        name: item.name,
        url: item.html_url,
      };

      // Include text match fragments if available
      if (item.text_matches && item.text_matches.length > 0) {
        result.matches = item.text_matches.map((tm: any) => // eslint-disable-line @typescript-eslint/no-explicit-any
          tm.fragment?.substring(0, 200),
        ).filter(Boolean);
      }

      return result;
    });

    return {
      found: data.total_count,
      showing: results.length,
      results,
    };
  },
});

// ─── getGitHubPR ───

const getGitHubPR = tool({
  description:
    "Fetch a pull request's metadata and diff from a GitHub repository. Returns title, description, state, and the full diff of changes.",
  inputSchema: z.object({
    owner: z.string().describe("Repository owner"),
    repo: z.string().describe("Repository name"),
    number: z.number().describe("Pull request number"),
  }),
  execute: async ({ owner, repo, number }: { owner: string; repo: string; number: number }) => {
    if (!isOwnerAllowed(owner)) {
      return { error: `Owner "${owner}" is not in the allowed owners list.` };
    }

    const { data, error } = await githubFetch(`/repos/${owner}/${repo}/pulls/${number}`);
    if (error) return { error };

    // Fetch the diff
    const { data: diff, error: diffError } = await githubFetch(
      `/repos/${owner}/${repo}/pulls/${number}`,
      { accept: "application/vnd.github.diff", raw: true },
    );

    // Fetch review comments
    const { data: comments } = await githubFetch(
      `/repos/${owner}/${repo}/pulls/${number}/comments?per_page=50`,
    );

    return {
      number: data.number,
      title: data.title,
      state: data.state,
      author: data.user?.login,
      branch: data.head?.ref,
      base: data.base?.ref,
      additions: data.additions,
      deletions: data.deletions,
      changed_files: data.changed_files,
      body: data.body ? truncate(data.body, 3000) : null,
      url: data.html_url,
      diff: diffError ? `(diff unavailable: ${diffError})` : truncate(diff as string, 12000),
      review_comments: Array.isArray(comments)
        ? comments.slice(0, 20).map((c: any) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
            author: c.user?.login,
            path: c.path,
            body: c.body?.substring(0, 500),
          }))
        : [],
    };
  },
});

// ─── Export all tools ───

export const githubTools = {
  readGitHubUrl,
  getGitHubRepo,
  getGitHubPR,
  listGitHubTree,
  readGitHubFile,
  getGitHubReadme,
  searchGitHubRepo,
};
