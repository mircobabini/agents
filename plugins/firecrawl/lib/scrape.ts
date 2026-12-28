/**
 * Firecrawl /v2/scrape wrapper.
 *
 * Pulls clean content from a single URL — handles JS-rendered SPAs and
 * bot-blocked sites that the in-process Readability path can't reach.
 *
 * `formats: ["markdown"]` and `onlyMainContent: true` are the typical
 * defaults; callers can opt into HTML, screenshots, or extracted links.
 */

import { getFirecrawlClient, FirecrawlError } from "./client";

export type ScrapeFormat = "markdown" | "html" | "rawHtml" | "links" | "screenshot";

export type ScrapeOptions = {
  formats?: ScrapeFormat[];
  onlyMainContent?: boolean;
  waitFor?: number;
  timeout?: number;
  proxy?: "auto" | "basic" | "stealth";
  maxAge?: number;
};

export type ScrapeResult = {
  url: string;
  markdown?: string;
  html?: string;
  rawHtml?: string;
  links?: string[];
  screenshot?: string;
  metadata?: {
    title?: string;
    description?: string;
    sourceURL?: string;
    statusCode?: number;
    [k: string]: unknown;
  };
};

type ScrapeRequestBody = {
  url: string;
  formats: ScrapeFormat[];
  onlyMainContent: boolean;
  waitFor?: number;
  timeout?: number;
  proxy?: "auto" | "basic" | "stealth";
  maxAge?: number;
};

type ScrapeResponse = {
  success: boolean;
  data?: ScrapeResult;
  error?: string;
};

/**
 * Scrape one URL. Returns the parsed `data` block on success; throws a
 * `FirecrawlError` (code `BAD_RESPONSE`) when Firecrawl reports `success:
 * false` or returns no `data`.
 */
export async function scrape(
  url: string,
  opts: ScrapeOptions = {},
): Promise<ScrapeResult> {
  const client = getFirecrawlClient();
  const body: ScrapeRequestBody = {
    url,
    formats: opts.formats && opts.formats.length > 0 ? opts.formats : ["markdown"],
    onlyMainContent: opts.onlyMainContent !== false,
  };
  if (typeof opts.waitFor === "number") body.waitFor = opts.waitFor;
  if (typeof opts.timeout === "number") body.timeout = opts.timeout;
  if (opts.proxy) body.proxy = opts.proxy;
  if (typeof opts.maxAge === "number") body.maxAge = opts.maxAge;

  const res = await client.post<ScrapeRequestBody, ScrapeResponse>(
    "/v2/scrape",
    body,
  );

  if (!res.success || !res.data) {
    throw new FirecrawlError(
      `scrape failed: ${res.error || "no data in response"}`,
      "BAD_RESPONSE",
    );
  }
  return res.data;
}
