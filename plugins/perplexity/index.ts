/**
 * Perplexity Plugin for Stranger Agents.
 *
 * Adds a Perplexity-backed web-search tool to chat agents:
 *
 *   1. Agent tool — perplexitySearch, visible to agents through the standard
 *      `tools:register` filter. Calls the Perplexity Sonar online model and
 *      returns a synthesized, cited answer.
 *
 *   2. System prompt section — a short note on when to reach for Perplexity
 *      vs. firecrawlSearch / readUrl.
 *
 * Configuration (env vars):
 *   PERPLEXITY_API_KEY   required for any tool call
 *   PERPLEXITY_BASE_URL  optional, defaults to https://api.perplexity.ai
 *
 * If PERPLEXITY_API_KEY is unset, the plugin still loads (so registration
 * succeeds) but every call returns a MISSING_API_KEY error payload. A warning
 * is logged at register time to make the misconfiguration obvious.
 */

import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import { workspacePluginAllows, type WorkspacePolicyContext } from "@/lib/workspaces";
import { perplexityTools } from "./tools";

const PERPLEXITY_PROMPT = `## Perplexity Search

**perplexitySearch** asks Perplexity's Sonar online model a question and returns a synthesized, cited answer from a live web search — one call gives you both the search and the summary.

- Reach for it for current events, news, recent releases, and fact-checking — anything fresher than your training cutoff.
- Pass \`recency\` ('hour'|'day'|'week'|'month') for time-sensitive questions.
- Prefer it over \`firecrawlSearch\`/\`readUrl\` when you want a direct answer rather than raw pages to read yourself; reach for those when you need the underlying page content.

Costs money per call — use deliberately, not by default.`;

const perplexityPlugin: StrangerAgentsPlugin = {
  name: "perplexity",
  label: "Perplexity",
  description: "Perplexity-backed web search tool (Sonar online model) with cited answers",

  register() {
    if (!process.env.PERPLEXITY_API_KEY) {
      console.warn(
        "[perplexity] plugin loaded but PERPLEXITY_API_KEY is unset — perplexitySearch will return MISSING_API_KEY on call",
      );
    }

    // Register the agent-facing tool.
    addFilter("tools:register", (tools: Record<string, unknown>, context?: WorkspacePolicyContext) => {
      const policy = context?.workspacePolicy;
      if (!workspacePluginAllows(policy, "perplexity", "tools", "perplexitySearch")
        && !workspacePluginAllows(policy, "perplexity", "tools", "perplexity")) return tools;
      return {
        ...tools,
        ...perplexityTools,
      };
    });

    // Inject usage guidance into the system prompt.
    addFilter("system:promptSections", (sections: unknown[], context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "perplexity", "context", "perplexity-tools")) return sections;
      return [
        ...sections,
        { id: "perplexity-tools", plugin: "perplexity", content: PERPLEXITY_PROMPT },
      ];
    });
  },
};

export default perplexityPlugin;
