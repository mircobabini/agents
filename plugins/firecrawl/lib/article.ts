/**
 * HTML article reader via Firecrawl — fallback for plain article URLs the
 * in-process Readability path can't reach (DNS failures, bot blocks, JS-only
 * SPAs). Mirrors `readYouTubeViaFirecrawl`'s shape; the feeds reader adapts
 * the return value into its `ExtractedArticle` type.
 */

import { scrape } from "./scrape";
import { FirecrawlError } from "./client";

export type ArticleArticle = {
  title: string;
  byline: string;
  source: string;
  body: string;
  excerpt: string;
  length: number;
};

export async function readArticleViaFirecrawl(url: string): Promise<ArticleArticle> {
  const scraped = await scrape(url, {
    formats: ["markdown"],
    onlyMainContent: true,
  });
  const body = (scraped.markdown || "").trim();
  if (!body) {
    throw new FirecrawlError("scrape returned no markdown body", "BAD_RESPONSE");
  }

  let source = "";
  try {
    source = new URL(url).host;
  } catch {
    /* ignore */
  }
  const title =
    (scraped.metadata && typeof scraped.metadata.title === "string"
      ? scraped.metadata.title
      : "") || "";
  const excerpt = body.slice(0, 200).replace(/\s+/g, " ").trim();

  return {
    title,
    byline: "",
    source,
    body,
    excerpt,
    length: body.length,
  };
}
