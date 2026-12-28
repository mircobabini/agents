/**
 * Firecrawl /v2/search wrapper.
 *
 * Web search with optional content hydration. When `scrapeOptions` is
 * passed, Firecrawl scrapes each result before returning so the caller
 * gets cited markdown bodies (not just snippets).
 *
 * `tbs` is Google's "time-based search" param — values like `qdr:d`,
 * `qdr:w`, `qdr:m`, `qdr:y` filter to the past day/week/month/year.
 */

import { getFirecrawlClient, FirecrawlError } from "./client";
import type { ScrapeFormat } from "./scrape";

export type SearchOptions = {
  limit?: number;
  tbs?: string;
  location?: string;
  scrapeFormats?: ScrapeFormat[];
};

export type SearchResult = {
  url: string;
  title: string;
  description?: string;
  position?: number;
  markdown?: string;
  html?: string;
};

type SearchRequestBody = {
  query: string;
  limit: number;
  tbs?: string;
  location?: string;
  scrapeOptions?: {
    formats: ScrapeFormat[];
    onlyMainContent: boolean;
  };
};

type SearchResponse = {
  success: boolean;
  data?: {
    web?: SearchResult[];
    news?: unknown[];
    images?: unknown[];
  };
  error?: string;
};

/**
 * Run a web search. Returns up to `limit` results (default 10). Pass
 * `scrapeFormats` to hydrate each result with extracted content in those
 * formats; without it, you get titles + URLs + snippets only.
 */
export async function search(
  query: string,
  opts: SearchOptions = {},
): Promise<SearchResult[]> {
  const client = getFirecrawlClient();
  const body: SearchRequestBody = {
    query,
    limit: typeof opts.limit === "number" ? opts.limit : 10,
  };
  if (opts.tbs) body.tbs = opts.tbs;
  if (opts.location) body.location = opts.location;
  if (opts.scrapeFormats && opts.scrapeFormats.length > 0) {
    body.scrapeOptions = {
      formats: opts.scrapeFormats,
      onlyMainContent: true,
    };
  }

  const res = await client.post<SearchRequestBody, SearchResponse>(
    "/v2/search",
    body,
  );

  if (!res.success || !Array.isArray(res.data?.web)) {
    throw new FirecrawlError(
      `search failed: ${res.error || "no data.web in response"}`,
      "BAD_RESPONSE",
    );
  }
  return res.data.web;
}
