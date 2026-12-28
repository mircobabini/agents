---
title: GitHub Plugin
summary: Read-only GitHub repository browsing and code reading tools
read_when:
  - Setting up GitHub repo access in Stranger Agents
  - Understanding what GitHub tools are available
  - Configuring GitHub authentication
  - Troubleshooting GitHub API access
---

# GitHub Plugin

Read-only tools for browsing and reading GitHub repositories. Users can paste GitHub URLs or reference repos by owner/name, and the AI will fetch content using the GitHub REST API.

## Tools

### readGitHubUrl

**Primary entry point.** Accepts any GitHub URL and automatically fetches the right content.

Supported URL formats:
- `github.com/owner/repo` — returns repo metadata
- `github.com/owner/repo/blob/branch/path/to/file` — returns file contents
- `github.com/owner/repo/tree/branch/path/to/dir` — returns directory listing
- `github.com/owner/repo/pull/123` — returns pull request metadata, diff, and review comments
- `raw.githubusercontent.com/owner/repo/branch/path` — returns raw file contents

### getGitHubRepo

Repository metadata: description, default branch, language, topics, stars, forks, license, visibility.

### listGitHubTree

List files and directories at a path. Supports two modes:
- **Non-recursive** (default): uses the Contents API, returns one directory level
- **Recursive**: uses the Git Trees API, returns the full tree (capped at 500 entries)

### readGitHubFile

Fetch file contents by owner/repo/path. Supports:
- Optional `ref` parameter for specific branches, tags, or commits
- Optional `startLine`/`endLine` for partial reads
- Falls back to the Git Blob API for files >1MB
- Output truncated at ~15K characters

### getGitHubReadme

Convenience tool that fetches the repo's README directly. Good for quick project overviews.

### searchGitHubRepo

Search within a repository using the GitHub Code Search API. Supports filters:
- `filename` — match specific filenames (e.g., `package.json`)
- `extension` — match file extensions (e.g., `ts`, `py`)
- `path` — restrict to files under a path prefix

Returns matching file paths with text match fragments.

### getGitHubPR

Fetch pull request metadata, changed files, patch/diff content, commits, and review comments.

## Configuration

### Authentication

The plugin resolves a GitHub token in this order:

1. `GITHUB_TOKEN` environment variable
2. `GITHUB_TOKEN` in `~/.env` file

No token is required for public repositories. Private repositories need a token with `repo` scope.

```bash
# .env.local (recommended)
GITHUB_TOKEN=ghp_your_token_here
```

### Access Restrictions

Optionally restrict which GitHub owners (orgs/users) can be accessed:

```bash
# .env.local
GITHUB_ALLOWED_OWNERS=my-org,my-username
```

If not set, all owners are allowed.

## Usage Examples

**Paste a URL:**
> "What is this repo? https://github.com/vercel/next.js"

**Browse a private repo:**
> "List the files in my-org/my-private-repo"

**Read a specific file:**
> "Read the CHANGELOG.md from vercel/next.js on the canary branch"

**Search for code:**
> "Search for 'createContext' in vercel/next.js"

## Limitations

- **Read-only.** No creating, updating, or deleting anything on GitHub.
- **Rate limits.** GitHub API allows 5,000 requests/hour with a token, 60/hour without.
- **File size.** Files over ~15K characters are truncated. Files over 1MB use the blob API fallback.
- **Search.** GitHub Code Search has its own indexing delays and limitations. Very new code may not appear immediately.
