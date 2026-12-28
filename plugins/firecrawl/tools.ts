/**
 * Agent-facing Firecrawl tools.
 *
 * These compose the plugin's lib/ primitives (scrape/search/map) into
 * tool definitions the chat agent can invoke. Each tool catches its
 * library errors and returns a structured `{ error }` payload instead
 * of throwing — the existing tool surface in this codebase expects
 * caught errors so the agent can react.
 */

import { tool } from "ai";
import { z } from "zod";
import { scrape } from "./lib/scrape";
import { search } from "./lib/search";
import { mapSite } from "./lib/map";
import { FirecrawlError } from "./lib/client";

function errorPayload(label: string, e: unknown): { error: string } {
  if (e instanceof FirecrawlError) {
    return { error: `${label} failed (${e.code}${e.status ? ` ${e.status}` : ""}): ${e.message}` };
  }
  const msg = e instanceof Error ? e.message : String(e);
  return { error: `${label} failed: ${msg}` };
}

export const firecrawlTools = {
  firecrawlScrape: tool({
    description:
      "Scrape a single URL via Firecrawl and return clean markdown. " +
      "Use for JS-rendered pages, SPAs, or sites that bot-block raw HTTP fetches — Firecrawl runs the page in a real browser on a clean IP. " +
      "Prefer `readUrl` for ordinary articles and YouTube videos (cheaper, cached); reach for `firecrawlScrape` when readUrl can't reach a page or when you need a specific format like raw HTML or extracted links. " +
      "Costs ~1 Firecrawl credit per call.",
    inputSchema: z.object({
      url: z.string().describe("The URL to scrape"),
      formats: z
        .array(z.enum(["markdown", "html", "rawHtml", "links", "screenshot"]))
        .optional()
        .describe("Which output formats to request. Defaults to ['markdown']."),
      onlyMainContent: z
        .boolean()
        .optional()
        .describe("Strip nav/footer/sidebar chrome. Defaults to true."),
      waitFor: z
        .number()
        .optional()
        .describe("Milliseconds to wait after page load before extracting (for slow-loading SPAs)."),
    }),
    execute: async ({ url, formats, onlyMainContent, waitFor }) => {
      try {
        const result = await scrape(url, { formats, onlyMainContent, waitFor });
        return {
          url: result.url,
          markdown: result.markdown,
          html: result.html,
          rawHtml: result.rawHtml,
          links: result.links,
          metadata: result.metadata,
        };
      } catch (e) {
        return errorPayload("firecrawlScrape", e);
      }
    },
  }),

  firecrawlSearch: tool({
    description:
      "Web search via Firecrawl. Returns search results with URL + title + snippet, optionally hydrated with full markdown bodies. " +
      "Use for current-events queries, fact-checking, finding sources on a topic, or any task where the agent needs fresh signal beyond its training cutoff. " +
      "Pass `recent` ('day'|'week'|'month'|'year') to time-filter. Pass `hydrate=true` to scrape each result before returning (costs 1 credit per result on top of the search credit).",
    inputSchema: z.object({
      query: z.string().describe("Search query"),
      limit: z
        .number()
        .optional()
        .describe("Max results to return (default 10)"),
      recent: z
        .enum(["day", "week", "month", "year"])
        .optional()
        .describe("Restrict to results from the past day/week/month/year"),
      hydrate: z
        .boolean()
        .optional()
        .describe("If true, scrape each result before returning so the response includes markdown bodies"),
    }),
    execute: async ({ query, limit, recent, hydrate }) => {
      const tbsMap: Record<string, string> = {
        day: "qdr:d",
        week: "qdr:w",
        month: "qdr:m",
        year: "qdr:y",
      };
      try {
        const results = await search(query, {
          limit,
          tbs: recent ? tbsMap[recent] : undefined,
          scrapeFormats: hydrate ? ["markdown"] : undefined,
        });
        return { results };
      } catch (e) {
        return errorPayload("firecrawlSearch", e);
      }
    },
  }),

  firecrawlMap: tool({
    description:
      "List the URLs on a site via Firecrawl's site-map endpoint. " +
      "Use to find a specific page on a large site when you know the domain but not the path, or to take inventory before deciding what to scrape. " +
      "Pass `search` to rank URLs by relevance to a term.",
    inputSchema: z.object({
      url: z.string().describe("Site URL (homepage or any page on the domain)"),
      search: z
        .string()
        .optional()
        .describe("Rank URLs by relevance to this term"),
      limit: z.number().optional().describe("Max URLs to return"),
      includeSubdomains: z
        .boolean()
        .optional()
        .describe("Include subdomains in the result set"),
    }),
    execute: async ({ url, search: q, limit, includeSubdomains }) => {
      try {
        const links = await mapSite(url, { search: q, limit, includeSubdomains });
        return { links };
      } catch (e) {
        return errorPayload("firecrawlMap", e);
      }
    },
  }),
};
