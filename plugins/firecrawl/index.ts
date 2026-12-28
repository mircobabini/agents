/**
 * Firecrawl Plugin for Stranger Agents.
 *
 * Adds Firecrawl-backed capabilities to the host:
 *
 *   1. Agent tools — firecrawlScrape, firecrawlSearch, firecrawlMap
 *      visible to chat agents through the standard `tools:register` filter.
 *
 *   2. Feeds YouTube reader — hooks the `feeds:read:youtube` filter so
 *      the feeds research loop can pull captions from YouTube watch URLs.
 *      The feeds plugin exposes the filter; this plugin provides the
 *      implementation. A different provider (Python youtube-transcript-api
 *      on a non-IP-blocked host, Whisper, etc.) could hook the same filter
 *      at a different priority without touching feeds.
 *
 *   2b. Feeds article fallback — hooks the `feeds:read:article` filter so
 *       the feeds reader can route around DNS failures, bot blocks, and
 *       JS-rendered SPAs that the in-process Readability path can't reach.
 *       Fires only on the primary path's failure branches, not by default,
 *       so it costs Firecrawl credits only when something is actually broken.
 *
 *   3. System prompt sections — agents get a short note on when to reach
 *      for Firecrawl vs. the existing readUrl/webFetch tools.
 *
 * Configuration (env vars):
 *   FIRECRAWL_API_KEY    required for any tool or filter call
 *   FIRECRAWL_BASE_URL   optional, defaults to https://api.firecrawl.dev
 *
 * If FIRECRAWL_API_KEY is unset, the plugin still loads (so the filter
 * registration succeeds) but every call throws MISSING_API_KEY. A warning
 * is logged at register time to make the misconfiguration obvious.
 */

import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import { workspacePluginAllows, type WorkspacePolicyContext } from "@/lib/workspaces";
import { firecrawlTools } from "./tools";
import {
  isYouTubeUrl,
  readYouTubeViaFirecrawl,
  type YouTubeArticle,
} from "./lib/youtube";
import {
  readArticleViaFirecrawl,
  type ArticleArticle,
} from "./lib/article";

const FIRECRAWL_PROMPT = `## Firecrawl Tools

Three tools backed by Firecrawl's hosted browser, useful when the in-process readers can't reach a page or you need fresh web search:

- **firecrawlScrape** for JS-rendered pages, SPAs, or sites that bot-block this host. Returns clean markdown by default; can also return HTML, links, or screenshots. Prefer \`readUrl\` for ordinary articles and YouTube — it is cheaper and cached. Reach for \`firecrawlScrape\` only when \`readUrl\` can't reach a page.
- **firecrawlSearch** for current-events queries and any task that needs signal fresher than your training cutoff. Optional \`recent='day'|'week'|'month'|'year'\` filter; \`hydrate=true\` to scrape each result before returning.
- **firecrawlMap** to list the URLs on a domain. Use when you know the site but not the path.

These cost ~1 Firecrawl credit per call. The hosted budget is shared across the whole instance, so use them deliberately, not by default.`;

const firecrawlPlugin: StrangerAgentsPlugin = {
  name: "firecrawl",
  label: "Firecrawl",
  description:
    "Firecrawl-backed scrape/search/map tools and a YouTube transcript provider for feeds",

  register() {
    if (!process.env.FIRECRAWL_API_KEY) {
      console.warn(
        "[firecrawl] plugin loaded but FIRECRAWL_API_KEY is unset — agent tools and the feeds:read:youtube filter will throw MISSING_API_KEY on call",
      );
    }

    // Hook the feeds plugin's YouTube reader filter. The feeds reader
    // passes { url } in args; we return a Promise<YouTubeArticle> that
    // the feeds reader awaits and adapts into ExtractedArticle.
    //
    // Convention: if `current` is non-null, another provider got there
    // first (or was registered at a lower priority). Leave it alone.
    addFilter(
      "feeds:read:youtube",
      (current: unknown, ctx: { url: string }) => {
        if (current) return current;
        if (!isYouTubeUrl(ctx.url)) return current;
        // Returns a Promise<YouTubeArticle>; the feeds caller awaits it.
        return readYouTubeViaFirecrawl(ctx.url);
      },
    );

    // Hook the feeds plugin's article fallback filter. The feeds reader
    // calls this only when its in-process Readability path has failed
    // (DNS error, bot block, EXTRACT_FAILED on a JS-rendered page). We
    // return a Promise<ArticleArticle> that the feeds reader awaits and
    // adapts into ExtractedArticle. YouTube URLs are handled by the
    // youtube filter above and never reach this one.
    addFilter(
      "feeds:read:article",
      (current: unknown, ctx: { url: string; reason: string }) => {
        if (current) return current;
        return readArticleViaFirecrawl(ctx.url);
      },
    );

    // Register agent-facing tools.
    addFilter("tools:register", (tools: Record<string, unknown>, context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "firecrawl", "tools", "firecrawl")) return tools;
      return {
        ...tools,
        ...firecrawlTools,
      };
    });

    // Inject usage guidance into the system prompt.
    addFilter("system:promptSections", (sections: unknown[], context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "firecrawl", "context", "firecrawl-tools")) return sections;
      return [
        ...sections,
        { id: "firecrawl-tools", plugin: "firecrawl", content: FIRECRAWL_PROMPT },
      ];
    });
  },
};

export default firecrawlPlugin;

// Re-export so consumers of the plugin can type-check against the shape
// the filter delivers.
export type { YouTubeArticle };
export type { ArticleArticle };
