/**
 * URL reader — fetches a URL, runs Mozilla Readability over the HTML, and
 * returns structured article content:
 *
 *   - HEAD-check first; bail early on 403/404/410/451
 *   - Skip blocked domains (paywalled / bot-blocking)
 *   - Readability extraction
 *   - Block-walker over article.content (preserves h1-h6/p/blockquote/pre/li)
 *   - Paywall snippet detection
 *   - Quality gate: min 200 words + min 3 sentence-ending punctuation marks
 *   - Excess-blank-line normalization
 *
 * Pure function with no DB side effects. The read_url tool wraps this for
 * chat use; the feed fetcher imports it directly to populate
 * feed_items.content_text on demand.
 */

import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import { applyFilters } from "@/lib/plugins/hooks";
// Static import, not just the feeds:read:youtube filter: plugin filters are
// registered per module graph, and route chunks don't reliably share the
// graph that loaded the plugin registry — the filter can silently be a no-op.
import { readYouTubeViaFirecrawl } from "@/plugins/firecrawl/lib/youtube";
import { quietJsdomConsole } from "./jsdom-console";
import { scanContent, sanitizeContent, validateUrl } from "./security";
import { isTregConfigured, isTregSocialUrl, readViaTreg } from "./treg-reader";
import {
  directPathEnabled,
  extractYouTubeId,
  fetchOEmbedMeta,
  fetchTranscriptDirect,
  YouTubeDirectError,
} from "./youtube-direct";

const USER_AGENT =
  process.env.STRANGER_AGENTS_READER_USER_AGENT ||
  process.env.STRANGER_AGENTS_FEEDS_USER_AGENT ||
  `Mozilla/5.0 (compatible; StrangerAgentsReader/0.2; +${process.env.STRANGER_AGENTS_URL || "https://example.com"})`;
const FETCH_TIMEOUT_MS = 20000;
const HEAD_TIMEOUT_MS = 5000;

// Paywall snippet phrases. Match on RSS snippet at ingest time and on the
// extracted body at read time.
//
// Intentionally NOT included: "subscribe to continue reading" and
// "subscribe to keep reading" — these are common closing CTAs on free
// Substack newsletters and would false-positive short free posts. The
// more-specific paid-subscriber phrasing below catches real paywalls
// without the risk.
export const PAYWALL_SNIPPET_PHRASES = [
  "this post is for paid subscribers",
  "this post is for paying subscribers",
  "this post is for subscribers",
  "subscribe to read",
  "subscribe to read the rest",
  "read the rest of this post",
  "paid subscribers only",
  "subscribers only",
  "for paid subscribers only",
  "already a paid subscriber",
  "upgrade to paid",
  "this is a preview",
  "unlock this post",
  "available to premium members",
  "become a paid subscriber",
  "content is for members only",
  "visible to paid subscribers",
  "rest of this post is for",
  "to view this content",
  "sign in to view",
  "continue reading with a subscription",
  "start your free trial to read",
];
export const PAYWALL_STUB_MIN_WORDS = 100;

// Domains that consistently fail (paywalled, bot-blocking).
const BLOCKED_DOMAINS = [
  "washingtonpost.com",
  "seedance.jimeng.ai",
  "packycastle.com",
  "openai.com",
  // Twitter/X 403s HEAD requests for unauthenticated callers. When a blog
  // embeds a tweet, the URL slips into feed_items and the reader retries
  // every tick. Bail fast — readUrl/firecrawlScrape can pull individual
  // tweets when an agent actually wants one.
  "twitter.com",
  "x.com",
];

const QUALITY_MIN_WORDS = 200;
const QUALITY_MIN_SENTENCES = 3;

export type ContentQuality = "good" | "thin" | "empty";

export type ExtractedArticle = {
  title: string;
  byline: string;
  source: string;
  siteName: string;
  finalUrl: string;
  body: string;
  bodyMarkdown: string;
  excerpt: string;
  length: number;
  wordCount: number;
  quality: ContentQuality;
  paywalled: boolean;
  reason?: string;
  /** Video length in seconds when a transcript exposed it. */
  durationSeconds?: number;
};

export class ReaderError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

function isBlockedDomain(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, "");
    return BLOCKED_DOMAINS.some(
      (d) => hostname === d || hostname.endsWith("." + d),
    );
  } catch {
    return false;
  }
}

/**
 * Walk Readability's HTML output into structured paragraph blocks,
 * preserving headings and list items. Falls back to textContent.
 */
function extractReadableArticleText(article: {
  content?: string | null;
  textContent?: string | null;
}): string {
  if (!article) return "";
  try {
    if (article.content && typeof article.content === "string") {
      const doc = new JSDOM(`<body>${article.content}</body>`, {
        virtualConsole: quietJsdomConsole(),
      });
      const body = doc.window.document.body;
      const blocks = body.querySelectorAll(
        "h1,h2,h3,h4,h5,h6,p,blockquote,pre,li",
      );
      if (blocks.length > 0) {
        const parts: string[] = [];
        blocks.forEach((el: Element) => {
          const text = (el.textContent || "").replace(/\s+/g, " ").trim();
          if (!text) return;
          if (el.tagName.toLowerCase() === "li") {
            parts.push(`- ${text}`);
          } else {
            parts.push(text);
          }
        });
        if (parts.length > 0) return parts.join("\n\n");
      }
    }
  } catch {
    /* fall through */
  }
  return (article.textContent || "").trim();
}

type ReadableArticleContent = {
  content?: string | null;
  textContent?: string | null;
};

const INLINE_BREAK = "\uE000";

function normalizeInlineWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/g, " ")
    .replace(new RegExp(` *${INLINE_BREAK} *`, "g"), "\n")
    .trim();
}

function collapseInlineWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

// Markdown link/image destinations can't hold bare parens (Dune_(novel)).
function markdownUrl(url: string): string {
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

// Wrap inline content in markers, keeping edge whitespace outside them so
// `<a>link </a>text` stays `[link](url) text` instead of gluing.
function wrapInline(content: string, open: string, close: string): string {
  const inner = content.trim();
  if (!inner) return content ? " " : "";
  const lead = /^\s/.test(content) ? " " : "";
  const trail = /\s$/.test(content) ? " " : "";
  return `${lead}${open}${inner}${close}${trail}`;
}

function renderInline(node: Node, pageUrl: string): string {
  if (node.nodeType === node.TEXT_NODE) return node.textContent || "";
  if (node.nodeType !== node.ELEMENT_NODE) return "";

  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  const children = () =>
    Array.from(element.childNodes)
      .map((child) => renderInline(child, pageUrl))
      .join("");

  if (tag === "br") return INLINE_BREAK;
  if (tag === "img") {
    const alt = (element.getAttribute("alt") || "").trim();
    const src = (element.getAttribute("src") || "").trim();
    if (!alt || !src) return "";
    return `![${alt}](${markdownUrl(src)})`;
  }

  // Whitespace-only wrappers (`from<span> </span>to`) still separate words.
  const content = collapseInlineWhitespace(children());
  if (!content) return "";
  if (tag === "a") {
    const href = (element.getAttribute("href") || "").trim();
    const lowerHref = href.toLowerCase();
    if (
      !href ||
      href.startsWith("#") ||
      lowerHref.startsWith("javascript:") ||
      lowerHref.startsWith("mailto:")
    ) {
      return content;
    }
    try {
      return wrapInline(content, "[", `](${markdownUrl(new URL(href, pageUrl).href)})`);
    } catch {
      return content;
    }
  }
  if (tag === "strong" || tag === "b") return wrapInline(content, "**", "**");
  if (tag === "em" || tag === "i") return wrapInline(content, "*", "*");
  if (tag === "code") return wrapInline(content, "`", "`");
  return content;
}

function renderListItemInline(element: Element, pageUrl: string): string {
  return Array.from(element.childNodes)
    .filter((child) => {
      if (child.nodeType !== child.ELEMENT_NODE) return true;
      const tag = (child as Element).tagName.toLowerCase();
      return tag !== "ul" && tag !== "ol";
    })
    .map((child) => renderInline(child, pageUrl))
    .join("");
}

function markdownBlocks(container: Element, pageUrl: string): string[] {
  const parts: string[] = [];
  for (const child of Array.from(container.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag === "pre") {
      const text = (child.textContent || "").replace(/\r\n?/g, "\n").trim();
      if (text) parts.push(`\`\`\`\n${text}\n\`\`\``);
      continue;
    }
    if (tag === "blockquote") {
      const nested = markdownBlocks(child, pageUrl);
      const content = nested.length > 0
        ? nested.join("\n\n")
        : normalizeInlineWhitespace(renderInline(child, pageUrl));
      if (content) {
        parts.push(content.split("\n").map((line) => `> ${line}`).join("\n"));
      }
      continue;
    }
    if (/^h[1-6]$/.test(tag)) {
      const text = normalizeInlineWhitespace(renderInline(child, pageUrl));
      if (text) parts.push(`${tag === "h1" || tag === "h2" ? "##" : "###"} ${text}`);
      continue;
    }
    if (tag === "p" || tag === "li") {
      const raw = tag === "li"
        ? renderListItemInline(child, pageUrl)
        : renderInline(child, pageUrl);
      const text = normalizeInlineWhitespace(raw);
      if (text) parts.push(tag === "li" ? `- ${text}` : text);
      if (tag === "li") {
        for (const nested of Array.from(child.children)) {
          const nestedTag = nested.tagName.toLowerCase();
          if (nestedTag === "ul" || nestedTag === "ol") parts.push(...markdownBlocks(nested, pageUrl));
        }
      }
      continue;
    }
    parts.push(...markdownBlocks(child, pageUrl));
  }
  return parts;
}

/** Walk Readability HTML into GitHub-flavored markdown blocks. */
export function extractReadableArticleMarkdown(
  article: ReadableArticleContent,
  pageUrl: string,
): string {
  if (!article) return "";
  try {
    if (article.content && typeof article.content === "string") {
      const doc = new JSDOM(`<body>${article.content}</body>`, {
        url: pageUrl,
        virtualConsole: quietJsdomConsole(),
      });
      const markdown = markdownBlocks(doc.window.document.body, pageUrl).join("\n\n");
      if (markdown.trim()) return markdown.trim();
    }
  } catch {
    /* fall through */
  }
  return (article.textContent || "").trim();
}

function countWords(text: string | null | undefined): number {
  return text ? text.split(/\s+/).filter(Boolean).length : 0;
}

/** The element whose direct <p> children hold the most words, or null when none clears the minimum. */
export function densestProseElement(document: Document, minWords = QUALITY_MIN_WORDS): Element | null {
  let best: Element | null = null;
  let bestWords = 0;
  const seen = new Set<Element>();
  for (const p of document.querySelectorAll("p")) {
    const parent = p.parentElement;
    if (!parent || seen.has(parent)) continue;
    seen.add(parent);
    let words = 0;
    for (const child of parent.children) {
      if (child.tagName === "P") words += countWords(child.textContent);
    }
    if (words > bestWords) {
      best = parent;
      bestWords = words;
    }
  }
  return bestWords >= minWords ? best : null;
}

/** Readability over just the densest prose block, for pages where whole-page scoring picks a footer. */
function parseDensestProse(html: string, pageUrl: string) {
  const source = new JSDOM(html, { url: pageUrl, virtualConsole: quietJsdomConsole() }).window.document;
  const block = densestProseElement(source);
  if (!block) return null;
  const isolated = new JSDOM("<!doctype html><html><head><title></title></head><body><article></article></body></html>", {
    url: pageUrl,
    virtualConsole: quietJsdomConsole(),
  }).window.document;
  isolated.title = source.title;
  isolated.querySelector("article")!.innerHTML = block.innerHTML;
  return new Readability(isolated).parse();
}

function normalizeExcessBlankLines(text: string): string {
  if (!text || typeof text !== "string") return "";
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line.trim() === "") {
      blankRun++;
      if (blankRun <= 2) out.push("");
    } else {
      blankRun = 0;
      out.push(line);
    }
  }
  return out.join("\n").trim();
}

export function classifyPaywall(text: string): { paywalled: boolean; reason?: string } {
  if (!text) return { paywalled: false };
  const lower = text.toLowerCase();
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const matches = PAYWALL_SNIPPET_PHRASES.filter((p) => lower.includes(p));
  if (matches.length >= 1 && wordCount < PAYWALL_STUB_MIN_WORDS) {
    return {
      paywalled: true,
      reason: `Paywall stub (${wordCount} words): "${matches[0]}"`,
    };
  }
  if (matches.length >= 2) {
    return {
      paywalled: true,
      reason: `Multiple paywall signals (${matches.length}): ${matches.slice(0, 2).join(", ")}`,
    };
  }
  return { paywalled: false };
}

function checkQuality(text: string): {
  quality: ContentQuality;
  wordCount: number;
  reason?: string;
} {
  if (!text || !text.trim()) return { quality: "empty", wordCount: 0 };
  const trimmed = text.trim();
  const wordCount = trimmed.split(/\s+/).filter((w) => w.length > 0).length;
  if (wordCount < QUALITY_MIN_WORDS) {
    return {
      quality: "thin",
      wordCount,
      reason: `only ${wordCount} words (min ${QUALITY_MIN_WORDS})`,
    };
  }
  const sentences = (trimmed.match(/[.!?]+/g) || []).length;
  if (sentences < QUALITY_MIN_SENTENCES) {
    return {
      quality: "thin",
      wordCount,
      reason: `only ${sentences} sentences (min ${QUALITY_MIN_SENTENCES})`,
    };
  }
  return { quality: "good", wordCount };
}

async function headCheck(
  url: string,
): Promise<{ accessible: boolean; status?: number; finalUrl?: string }> {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(HEAD_TIMEOUT_MS),
      headers: { "User-Agent": USER_AGENT },
    });
    const finalUrl = res.url || undefined;
    if (res.status === 405) return { accessible: true, finalUrl }; // server doesn't support HEAD
    if ([403, 404, 410, 451].includes(res.status)) {
      return { accessible: false, status: res.status, finalUrl };
    }
    return { accessible: true, finalUrl };
  } catch {
    return { accessible: true };
  }
}

/**
 * YouTube watch/embed/youtu.be URLs go through a filter hook so a plugin
 * (firecrawl, in current deployments) can provide transcript reading.
 * Shorts are filtered out at the feed-parser layer so we don't see them
 * here, but defensive detection still recognizes them.
 */
function isYouTubeUrl(url: string): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") return true;
    if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return false;
    return (
      u.pathname === "/watch" ||
      u.pathname.startsWith("/shorts/") ||
      u.pathname.startsWith("/embed/")
    );
  } catch {
    return false;
  }
}

/**
 * Adapt a `feeds:read:youtube` or `feeds:read:article` filter result into
 * the ExtractedArticle shape this module returns. Source defaults to
 * `defaultSource` when the filter handler didn't supply one (e.g. the
 * youtube adapter passes "youtube.com"; the article adapter passes the
 * URL's hostname).
 */
function adaptFilterResult(
  raw: unknown,
  url: string,
  filterName: string,
  defaultSource: string,
): ExtractedArticle {
  if (!raw || typeof raw !== "object") {
    throw new ReaderError(
      `${filterName} filter returned a non-object for ${url}`,
      "BAD_FILTER_RESULT",
    );
  }
  const r = raw as {
    title?: unknown;
    byline?: unknown;
    source?: unknown;
    body?: unknown;
    excerpt?: unknown;
    length?: unknown;
    durationSeconds?: unknown;
  };
  let body = typeof r.body === "string" ? r.body : "";
  if (!body.trim()) {
    throw new ReaderError(
      `${filterName} filter returned empty body for ${url}`,
      "BAD_FILTER_RESULT",
    );
  }
  body = applySecurityScan(normalizeExcessBlankLines(body), url);
  const bodyMarkdown = body;
  const paywall = classifyPaywall(body);
  const quality = checkQuality(body);
  return {
    title: (typeof r.title === "string" ? r.title : "Untitled").trim(),
    byline: (typeof r.byline === "string" ? r.byline : "").trim(),
    source: typeof r.source === "string" && r.source ? r.source : defaultSource,
    siteName: "",
    finalUrl: url,
    body,
    bodyMarkdown,
    excerpt: (typeof r.excerpt === "string" ? r.excerpt : "").trim(),
    length: typeof r.length === "number" ? r.length : body.length,
    wordCount: quality.wordCount,
    quality: quality.quality,
    paywalled: paywall.paywalled,
    reason: paywall.reason || quality.reason,
    ...(typeof r.durationSeconds === "number" && r.durationSeconds > 0
      ? { durationSeconds: r.durationSeconds }
      : {}),
  };
}

/**
 * Scan an extracted body (or a watch description) for prompt-injection /
 * suspicious content before it reaches any LLM pass. Reject → throw
 * ReaderError SECURITY_REJECT (never laundered through fallbacks);
 * sanitize → return the cleaned body.
 */
export function applySecurityScan(body: string, url: string): string {
  const scan = scanContent(body, url);
  if (scan.action === "reject") {
    throw new ReaderError(
      `Content rejected by security scan (score ${scan.score}): ${scan.issues.join("; ")}`,
      "SECURITY_REJECT",
    );
  }
  if (scan.action === "sanitize") {
    console.warn(
      `[feeds:security] sanitizing content from ${url} (score ${scan.score}): ${scan.issues.join("; ")}`,
    );
    return sanitizeContent(body);
  }
  return body;
}

/**
 * Direct YouTube transcript read (youtube-transcript-api). Tried before the
 * feeds:read:youtube filter when the box can reach YouTube — see
 * youtube-direct.ts for the availability/cooldown logic.
 */
async function tryYouTubeDirect(url: string): Promise<ExtractedArticle | null> {
  const videoId = extractYouTubeId(url);
  if (!videoId) return null;
  if (!(await directPathEnabled())) return null;
  try {
    const transcript = await fetchTranscriptDirect(videoId);
    const meta = await fetchOEmbedMeta(videoId);
    const body = applySecurityScan(normalizeExcessBlankLines(transcript.text), url);
    const quality = checkQuality(body);
    return {
      title: meta.title,
      byline: meta.author,
      source: "youtube.com",
      siteName: "YouTube",
      finalUrl: url,
      body,
      bodyMarkdown: body,
      excerpt: body.slice(0, 300),
      length: body.length,
      wordCount: quality.wordCount,
      quality: quality.quality,
      paywalled: false,
      reason: quality.reason,
      ...(transcript.durationSeconds ? { durationSeconds: transcript.durationSeconds } : {}),
    };
  } catch (e) {
    if (e instanceof ReaderError) throw e; // security reject — don't launder
    if (e instanceof YouTubeDirectError && e.code === "NO_TRANSCRIPT") {
      if (/\b(TranscriptsDisabled|VideoUnavailable|AgeRestricted)\b/.test(e.message)) {
        throw new ReaderError(`No transcript available (${e.message})`, "NO_TRANSCRIPT");
      }
      // NoTranscriptFound can still occasionally be surfaced by Firecrawl.
      console.warn(`[feeds:youtube] direct: no transcript for ${videoId} (${e.message}) — trying fallback provider`);
      return null;
    }
    console.warn(
      `[feeds:youtube] direct path failed for ${videoId} (${e instanceof Error ? e.message : String(e)}) — trying fallback provider`,
    );
    return null;
  }
}

/**
 * Try the `feeds:read:article` fallback filter. Returns the adapted result
 * on success, or null when no handler is registered, none returned a body,
 * or the fallback handler itself threw. Callers raise their original
 * primary-path error when this returns null, so a Firecrawl-side failure
 * never masks the underlying network or HTTP error.
 */
async function tryArticleFallback(
  url: string,
  reason: string,
  finalUrl?: string,
  allowTreg = false,
): Promise<ExtractedArticle | null> {
  const resolved = finalUrl || url;
  let host = "";
  try {
    host = new URL(resolved).host;
  } catch {
    /* ignore */
  }
  try {
    const filtered = applyFilters<unknown>(
      "feeds:read:article",
      null,
      { url, reason },
    );
    const result = filtered instanceof Promise ? await filtered : filtered;
    if (result != null) {
      const article = adaptFilterResult(result, url, "feeds:read:article", host);
      return { ...article, finalUrl: resolved };
    }
  } catch (e) {
    if (e instanceof ReaderError && e.code === "SECURITY_REJECT") throw e;
    console.warn(
      `[feeds:read:article] fallback failed for ${url} (primary reason: ${reason}): ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (allowTreg && isTregConfigured()) {
    try {
      const tregRes = await readViaTreg(url, { mode: "extract" });
      if (tregRes) {
        const article = adaptFilterResult(tregRes, url, "feeds:read:treg", host);
        return { ...article, finalUrl: resolved };
      }
    } catch (e) {
      if (e instanceof ReaderError && e.code === "SECURITY_REJECT") throw e;
      console.warn(
        `[feeds:read:treg] fallback failed for ${url} (primary reason: ${reason}): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  return null;
}

/**
 * Status codes from the primary HEAD check or GET response that are worth
 * a Firecrawl fallback attempt: bot blocks (401, 403, 429, 451), and
 * server-side blips (5xx) where Firecrawl's browser layer may still
 * succeed. 404/410 are genuinely gone; don't burn a credit on them.
 */
function shouldFallbackOnStatus(status: number | undefined): boolean {
  if (!status) return true; // unknown status = network-level failure
  if (status === 401 || status === 403 || status === 429 || status === 451) return true;
  if (status >= 500 && status < 600) return true;
  return false;
}

export async function fetchAndExtract(
  url: string,
  options?: { allowTreg?: boolean },
): Promise<ExtractedArticle> {
  const urlCheck = validateUrl(url);
  if (!urlCheck.valid) {
    throw new ReaderError(`URL rejected: ${urlCheck.reason}`, "INVALID_URL");
  }

  // YouTube: direct transcript path first (when this box can reach YouTube),
  // then the feeds:read:youtube filter (firecrawl, in current deployments).
  // The HTML path below can't extract anything useful from a watch page
  // (it's mostly JS chrome).
  if (isYouTubeUrl(url)) {
    const direct = await tryYouTubeDirect(url);
    if (direct) return direct;
    let result: unknown = null;
    let filterThrew = false;
    try {
      const filtered = applyFilters<unknown>("feeds:read:youtube", null, { url });
      result = filtered instanceof Promise ? await filtered : filtered;
    } catch (e) {
      if (e instanceof ReaderError && e.code === "SECURITY_REJECT") throw e;
      filterThrew = true;
      console.warn(
        `[feeds:youtube] filter failed for ${url}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (result == null && !filterThrew && process.env.FIRECRAWL_API_KEY) {
      try {
        result = await readYouTubeViaFirecrawl(url);
      } catch (e) {
        console.warn(
          `[feeds:youtube] firecrawl fallback failed for ${url}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    if (result == null) {
      throw new ReaderError(
        `YouTube URL but no transcript provider succeeded — direct path unavailable/failed and no fallback provider (firecrawl) returned content`,
        "NO_YOUTUBE_READER",
      );
    }
    return adaptFilterResult(result, url, "feeds:read:youtube", "youtube.com");
  }

  const allowTreg = Boolean(options?.allowTreg);
  if (allowTreg && isTregConfigured() && isTregSocialUrl(url)) {
    try {
      const tregRes = await readViaTreg(url, { mode: "social" });
      if (tregRes) {
        return adaptFilterResult(tregRes, url, "feeds:read:treg", tregRes.source);
      }
    } catch (e) {
      if (e instanceof ReaderError && e.code === "SECURITY_REJECT") throw e;
      console.warn(
        `[feeds:read:treg] social read failed for ${url}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  if (isBlockedDomain(url)) {
    throw new ReaderError(`Blocked domain (paywall/bot): ${url}`, "BLOCKED_DOMAIN");
  }

  const head = await headCheck(url);
  if (!head.accessible) {
    if (shouldFallbackOnStatus(head.status)) {
      const fb = await tryArticleFallback(url, `HEAD_${head.status || "ERR"}`, head.finalUrl, allowTreg);
      if (fb) return fb;
    }
    throw new ReaderError(
      `HEAD check failed: HTTP ${head.status}`,
      `HEAD_${head.status || "ERR"}`,
    );
  }

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (e) {
    const fb = await tryArticleFallback(url, "NETWORK", head.finalUrl, allowTreg);
    if (fb) return fb;
    throw new ReaderError(
      `Network error fetching ${url}: ${e instanceof Error ? e.message : String(e)}`,
      "NETWORK",
    );
  }

  if (!response.ok) {
    if (shouldFallbackOnStatus(response.status)) {
      const fb = await tryArticleFallback(url, `HTTP_${response.status}`, response.url || head.finalUrl, allowTreg);
      if (fb) return fb;
    }
    throw new ReaderError(
      `HTTP ${response.status} ${response.statusText}`,
      `HTTP_${response.status}`,
    );
  }

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  const finalUrl = response.url || url;
  if (contentType.includes("application/pdf") || finalUrl.toLowerCase().endsWith(".pdf")) {
    throw new ReaderError("PDF reading not supported in v1", "UNSUPPORTED_TYPE");
  }

  const html = await response.text();
  const dom = new JSDOM(html, { url: finalUrl, virtualConsole: quietJsdomConsole() });
  const siteName =
    dom.window.document.querySelector('meta[property="og:site_name"]')?.getAttribute("content")?.trim() ||
    dom.window.document.querySelector('meta[name="application-name"]')?.getAttribute("content")?.trim() ||
    "";
  const reader = new Readability(dom.window.document);
  let article = reader.parse();
  if (countWords(article?.textContent) < QUALITY_MIN_WORDS) {
    const dense = parseDensestProse(html, finalUrl);
    if (dense && countWords(dense.textContent) > countWords(article?.textContent)) {
      article = { ...dense, title: article?.title || dense.title, byline: article?.byline || dense.byline };
    }
  }

  if (!article || !article.textContent) {
    const fb = await tryArticleFallback(url, "EXTRACT_FAILED", undefined, allowTreg);
    if (fb) return fb;
    throw new ReaderError(
      "Readability could not extract article content",
      "EXTRACT_FAILED",
    );
  }

  let host = "";
  try {
    host = new URL(finalUrl).host;
  } catch {
    /* ignore */
  }

  const structured = extractReadableArticleText({
    content: article.content,
    textContent: article.textContent,
  });
  const body = applySecurityScan(normalizeExcessBlankLines(structured), url);
  const markdown = extractReadableArticleMarkdown(
    { content: article.content, textContent: article.textContent },
    finalUrl,
  );
  const bodyMarkdown = applySecurityScan(normalizeExcessBlankLines(markdown || body), url);

  const paywall = classifyPaywall(body);
  const quality = checkQuality(body);

  return {
    title: (article.title || dom.window.document.title || "Untitled").trim(),
    byline: (article.byline || "").trim(),
    source: host,
    siteName,
    finalUrl,
    body,
    bodyMarkdown,
    excerpt: (article.excerpt || "").trim(),
    length: article.length || 0,
    wordCount: quality.wordCount,
    quality: quality.quality,
    paywalled: paywall.paywalled,
    reason: paywall.reason || quality.reason,
  };
}

export type { ReadDepth } from "./depth";
