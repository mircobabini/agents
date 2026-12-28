/**
 * Feed discovery and parsing.
 *
 * Given an arbitrary URL, resolve it to a canonical RSS/Atom feed URL by:
 *   1. Recognizing direct RSS/Atom URLs (extension hint or content-type)
 *   2. YouTube channel pages → /feeds/videos.xml?channel_id=UC...
 *   3. HTML autodiscovery (link rel="alternate" type="application/rss+xml")
 */

import { JSDOM } from "jsdom";
import Parser from "rss-parser";
import { classifyPaywall } from "./reader";
import { quietJsdomConsole } from "./jsdom-console";

const USER_AGENT =
  process.env.STRANGER_AGENTS_FEEDS_USER_AGENT ||
  `Mozilla/5.0 (compatible; StrangerAgentsFeeds/0.1; +${process.env.STRANGER_AGENTS_URL || "https://example.com"})`;
const FEED_TIMEOUT_MS = 20000;
const HEAD_TIMEOUT_MS = 8000;
const HTML_TIMEOUT_MS = 15000;

const RSS_HINT_REGEX = /\.(rss|xml|atom)(\?|$)/i;
const RSS_CONTENT_TYPES = [
  "application/rss+xml",
  "application/atom+xml",
  "application/xml",
  "text/xml",
];

export type FeedKind = "rss" | "atom" | "youtube";

export type ResolvedFeed = {
  feedUrl: string;
  sourceUrl: string;
  kind: FeedKind;
};

export type ParsedFeedItem = {
  guid: string;
  url: string;
  title: string;
  author: string | null;
  publishedAt: string | null;
  summary: string;
};

export type ParsedFeed = {
  title: string;
  siteUrl: string | null;
  items: ParsedFeedItem[];
};

const parser = new Parser({
  timeout: FEED_TIMEOUT_MS,
  headers: { "User-Agent": USER_AGENT },
});

export class DiscoverError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

function youtubeChannelFeed(url: string): string | null {
  try {
    const u = new URL(url);
    if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/channel\/(UC[A-Za-z0-9_-]{20,})/);
    if (m) {
      return `https://www.youtube.com/feeds/videos.xml?channel_id=${m[1]}`;
    }
    return null;
  } catch {
    return null;
  }
}

async function isLikelyRssUrl(url: string): Promise<boolean> {
  if (RSS_HINT_REGEX.test(url)) return true;
  try {
    const res = await fetch(url, {
      method: "HEAD",
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(HEAD_TIMEOUT_MS),
      redirect: "follow",
    });
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    return RSS_CONTENT_TYPES.some((t) => ct.includes(t));
  } catch {
    return false;
  }
}

async function discoverFeedFromHtml(url: string): Promise<string | null> {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(HTML_TIMEOUT_MS),
    redirect: "follow",
  });
  if (!res.ok) {
    throw new DiscoverError(`HTTP ${res.status} fetching ${url}`, "HTTP_ERROR");
  }
  const html = await res.text();
  const dom = new JSDOM(html, { url, virtualConsole: quietJsdomConsole() });
  const links = dom.window.document.querySelectorAll('link[rel="alternate"]');
  for (const link of Array.from(links)) {
    const type = (link.getAttribute("type") || "").toLowerCase();
    if (RSS_CONTENT_TYPES.some((t) => type.includes(t))) {
      const href = link.getAttribute("href");
      if (href) return new URL(href, url).toString();
    }
  }
  return null;
}

/**
 * Resolve an input URL to a canonical feed URL.
 * Throws DiscoverError with code='NO_FEED_FOUND' if nothing works.
 */
export async function resolveFeedUrl(input: string): Promise<ResolvedFeed> {
  const yt = youtubeChannelFeed(input);
  if (yt) return { feedUrl: yt, sourceUrl: input, kind: "youtube" };

  if (await isLikelyRssUrl(input)) {
    return { feedUrl: input, sourceUrl: input, kind: "rss" };
  }

  const found = await discoverFeedFromHtml(input);
  if (found) return { feedUrl: found, sourceUrl: input, kind: "rss" };

  throw new DiscoverError(
    `No RSS/Atom feed found for: ${input}`,
    "NO_FEED_FOUND",
  );
}

// YouTube channel feed URL fingerprint. Used to scope age-based filtering
// to YouTube feeds only — captions are typically unavailable for <1d and
// transcript links rot for >1y, which is why those windows get skipped.
const YOUTUBE_FEED_URL = "youtube.com/feeds/videos.xml";
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ONE_YEAR_MS = 365 * ONE_DAY_MS;

/**
 * YouTube Shorts almost never have captions, so the read pipeline can't
 * extract content from them — every attempt fails with "Readability could
 * not extract article content" and burns a research-budget slot for no
 * gain. Channel feeds (videos.xml?channel_id=…) mix Shorts and regular
 * uploads; we detect Shorts purely from the canonical link, which YouTube
 * emits as https://www.youtube.com/shorts/<videoId>.
 */
function isYouTubeShort(url: string): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return /(^|\.)youtube\.com$/i.test(u.hostname) && u.pathname.startsWith("/shorts/");
  } catch {
    return false;
  }
}

/** Fetch and parse a feed by its canonical URL. */
export async function fetchFeed(feedUrl: string): Promise<ParsedFeed> {
  const parsed = await parser.parseURL(feedUrl);
  const isYouTube = feedUrl.includes(YOUTUBE_FEED_URL);
  const now = Date.now();

  const items: ParsedFeedItem[] = (parsed.items || [])
    .filter((item) => {
      // Hygiene: can't queue something we can't link to.
      if (!item.link) return false;

      // YouTube Shorts: Readability can't extract from them and they burn
      // a research-budget slot for no gain.
      if (isYouTubeShort(item.link)) return false;

      // YouTube age filter. Skip just-published videos (caption availability
      // hasn't caught up) and very old ones (transcript link rot, less
      // likely to be relevant).
      if (isYouTube) {
        const pub = item.isoDate || item.pubDate;
        if (pub) {
          const t = Date.parse(pub);
          if (!Number.isNaN(t)) {
            const age = now - t;
            if (age < ONE_DAY_MS || age > ONE_YEAR_MS) return false;
          }
        }
      }

      // RSS snippet paywall pre-filter — stop obvious paywalled stubs
      // ("Subscribe to read", "This post is for paid subscribers", …)
      // from ever reaching the queue. Uses the same classifier the
      // read-time pipeline uses against the full body, but against the
      // RSS snippet here.
      const snippet = (item.contentSnippet || "").trim();
      if (snippet && classifyPaywall(snippet).paywalled) return false;

      return true;
    })
    .map((item) => {
      const guid =
        item.guid ||
        item.link ||
        `${item.title || ""}-${item.pubDate || item.isoDate || ""}`;
      return {
        guid,
        url: item.link || "",
        title: (item.title || "").trim(),
        author: (item.creator || item.author || null) as string | null,
        publishedAt: item.isoDate || item.pubDate || null,
        summary: (item.contentSnippet || item.summary || item.content || "").trim(),
      };
    });
  return {
    title: parsed.title || "",
    siteUrl: parsed.link || null,
    items,
  };
}
