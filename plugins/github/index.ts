/**
 * GitHub Plugin for Stranger Agents.
 *
 * Provides read-only tools for browsing and reading GitHub repositories:
 * - readGitHubUrl: Parse any GitHub URL and fetch its content (repos, files, PRs, issues)
 * - getGitHubRepo: Repository metadata
 * - getGitHubPR: Pull request metadata + diff + review comments
 * - listGitHubTree: Browse files/directories
 * - readGitHubFile: Read file contents
 * - getGitHubReadme: Quick README access
 * - searchGitHubRepo: Search code within a repo
 *
 * Configuration (env vars):
 * - GITHUB_TOKEN: Personal access token (optional for public repos, required for private)
 * - GITHUB_ALLOWED_OWNERS: Comma-separated list of allowed orgs/users (optional)
 */

import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import { workspacePluginAllows, type WorkspacePolicyContext } from "@/lib/workspaces";
import { githubTools } from "./tools";

const GITHUB_PROMPT = `## GitHub Tools

You have read-only access to GitHub repositories. When a user shares a GitHub URL, use **readGitHubUrl** to parse and fetch it automatically — it handles repo pages, file links, pull request URLs, and issue URLs. For deeper exploration:
- **getGitHubRepo** for repo metadata and overview
- **getGitHubPR** for pull request details, diff, and review comments
- **listGitHubTree** to browse directory structure
- **readGitHubFile** to read specific files (supports line ranges)
- **getGitHubReadme** for a quick project summary
- **searchGitHubRepo** to find code or files within a repo

These tools are read-only. You cannot create, modify, or delete anything on GitHub through them.`;

const githubPlugin: StrangerAgentsPlugin = {
  name: "github",
  label: "GitHub",
  description: "Read-only GitHub repository browsing and code reading tools",

  register() {
    // Register all GitHub tools
    addFilter("tools:register", (tools: Record<string, unknown>, context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "github", "tools", "github")) return tools;
      return { ...tools, ...githubTools };
    });

    // Inject usage guidance into system prompt
    addFilter("system:promptSections", (sections: unknown[], context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "github", "context", "github-tools")) return sections;
      return [...sections, { id: "github-tools", plugin: "github", content: GITHUB_PROMPT }];
    });
  },
};

export default githubPlugin;
