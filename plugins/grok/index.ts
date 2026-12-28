/**
 * Grok Plugin for Stranger Agents.
 *
 * Adds grokSearch — live web + X search through xAI's Responses API — plus a
 * short prompt section on when to use it.
 *
 * Configuration (env vars):
 *   XAI_API_KEY        optional; if unset, uses Grok Build OAuth from GROK_AUTH_FILE
 *   GROK_AUTH_FILE     optional, defaults to ~/.pi/agent/auth.json
 *   GROK_SEARCH_MODEL  optional, defaults to grok-4.5
 *   XAI_BASE_URL       optional, defaults to https://api.x.ai/v1
 */

import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import { workspacePluginAllows, type WorkspacePolicyContext } from "@/lib/workspaces";
import { grokTools } from "./tools";

const GROK_PROMPT = `## Grok Search

**grokSearch** runs a live Grok web search (plus X/Twitter with \`x: true\`) and returns a synthesized answer with source links.

- Reach for it for current events, what people are saying right now, and finding specific YouTube videos, posts, and threads (\`domains: ["youtube.com"]\`).
- \`recent: true\` biases toward the last 1–2 weeks.
- When the user says "use grok", call this tool — don't shell out to a CLI.
- For a second opinion use perplexitySearch if available; to read a source in full use readUrl or firecrawlScrape.`;

const grokPlugin: StrangerAgentsPlugin = {
  name: "grok",
  label: "Grok",
  description: "Grok live web + X search (xAI Responses API) with cited answers",

  register() {
    addFilter("tools:register", (tools: Record<string, unknown>, context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "grok", "tools", "grokSearch")) return tools;
      return { ...tools, ...grokTools };
    });

    addFilter("system:promptSections", (sections: unknown[], context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "grok", "context", "grok-tools")) return sections;
      return [...sections, { id: "grok-tools", plugin: "grok", content: GROK_PROMPT }];
    });
  },
};

export default grokPlugin;
