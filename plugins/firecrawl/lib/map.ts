/**
 * Firecrawl /v2/map wrapper.
 *
 * Returns the URL list of a site. Handy for "find me the X page on this
 * domain" or for taking inventory of a docs section before deciding what
 * to scrape.
 */

import { getFirecrawlClient, FirecrawlError } from "./client";

export type MapOptions = {
  search?: string;
  limit?: number;
  includeSubdomains?: boolean;
};

type MapRequestBody = {
  url: string;
  search?: string;
  limit?: number;
  includeSubdomains?: boolean;
};

type MapLink = {
  url: string;
  title?: string;
  description?: string;
};

type MapResponse = {
  success: boolean;
  links?: Array<string | MapLink>;
  error?: string;
};

/**
 * Map a site. Returns an array of URLs found via sitemap + link crawl.
 * `search` ranks URLs by relevance to the query term.
 */
export async function mapSite(
  url: string,
  opts: MapOptions = {},
): Promise<string[]> {
  const client = getFirecrawlClient();
  const body: MapRequestBody = { url };
  if (opts.search) body.search = opts.search;
  if (typeof opts.limit === "number") body.limit = opts.limit;
  if (typeof opts.includeSubdomains === "boolean") {
    body.includeSubdomains = opts.includeSubdomains;
  }

  const res = await client.post<MapRequestBody, MapResponse>("/v2/map", body);

  if (!res.success || !Array.isArray(res.links)) {
    throw new FirecrawlError(
      `map failed: ${res.error || "no links in response"}`,
      "BAD_RESPONSE",
    );
  }
  return res.links
    .map((link) => (typeof link === "string" ? link : link?.url))
    .filter((u): u is string => typeof u === "string" && u.length > 0);
}
