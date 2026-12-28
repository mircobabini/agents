/**
 * YouTube transcript reader via Firecrawl.
 *
 * Firecrawl's /scrape on a YouTube watch URL returns markdown with the
 * full caption track under a `## Transcript` heading. We extract the
 * transcript portion, strip the `[mm:ss]` timestamp prefixes (noise for
 * downstream LLM reading), and pair it with title/byline from oEmbed
 * (a free public endpoint, no IP block).
 *
 * Shorts are filtered out at the feed-parser layer (`plugins/feeds/lib/
 * discover.ts`), so this code never sees /shorts/ URLs in production —
 * but `extractVideoId` still recognizes them for defense in depth.
 */

import { scrape } from "./scrape";
import { FirecrawlError } from "./client";
import { scrapedDurationSeconds } from "./youtube-duration";

const TRANSCRIPT_HEADING_RE = /^##\s+Transcript\s*$/im;
const TIMESTAMP_PREFIX_RE = /\[\d{1,2}:\d{2}(?::\d{2})?\]\s*/g;

export type YouTubeArticle = {
  title: string;
  byline: string;
  source: string;
  body: string;
  excerpt: string;
  length: number;
  /** Video length from the scrape, else the last caption timestamp (a lower bound). */
  durationSeconds?: number;
};

export type YouTubeErrorCode =
  | "NO_VIDEO_ID"
  | "NO_TRANSCRIPT"
  | "OEMBED_FAILED";

export class YouTubeError extends Error {
  code: YouTubeErrorCode;
  constructor(message: string, code: YouTubeErrorCode) {
    super(message);
    this.code = code;
  }
}

export function isYouTubeUrl(url: string): boolean {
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

export function extractVideoId(url: string): string | null {
  try {
    const u = new URL(url);
    const isId = (s: string) => /^[A-Za-z0-9_-]{11}$/.test(s);

    if (u.hostname === "youtu.be") {
      const id = u.pathname.replace(/^\//, "").split("/")[0];
      return isId(id) ? id : null;
    }
    if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return null;
    if (u.pathname.startsWith("/shorts/")) {
      const id = u.pathname.split("/")[2] || "";
      return isId(id) ? id : null;
    }
    if (u.pathname.startsWith("/embed/")) {
      const id = u.pathname.split("/")[2] || "";
      return isId(id) ? id : null;
    }
    const v = u.searchParams.get("v");
    return v && isId(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Split Firecrawl's markdown on the `## Transcript` heading and clean the
 * transcript body. Returns null when no Transcript section is present —
 * caller maps that to NO_TRANSCRIPT.
 */
function extractTranscriptFromMarkdown(
  markdown: string,
): { text: string; durationSeconds?: number } | null {
  if (!markdown) return null;
  const match = TRANSCRIPT_HEADING_RE.exec(markdown);
  if (!match || typeof match.index !== "number") return null;
  const after = markdown.slice(match.index + match[0].length);
  const durationSeconds = lastTimestampSeconds(after);
  const cleaned = after
    .replace(TIMESTAMP_PREFIX_RE, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned.length > 0 ? { text: cleaned, durationSeconds } : null;
}

function lastTimestampSeconds(text: string): number | undefined {
  let last: number | undefined;
  for (const m of text.matchAll(/\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/g)) {
    last = m[3] !== undefined
      ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
      : Number(m[1]) * 60 + Number(m[2]);
  }
  return last;
}

type OembedResponse = {
  title?: string;
  author_name?: string;
};

async function fetchOembed(videoId: string): Promise<{ title: string; author: string }> {
  const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(10_000),
      headers: { "User-Agent": "Mozilla/5.0 (compatible; StrangerAgentsFirecrawl/0.1)" },
    });
    if (!res.ok) {
      return { title: `YouTube ${videoId}`, author: "YouTube" };
    }
    const data = (await res.json()) as OembedResponse;
    return {
      title: data.title || `YouTube ${videoId}`,
      author: data.author_name || "YouTube",
    };
  } catch {
    return { title: `YouTube ${videoId}`, author: "YouTube" };
  }
}

/**
 * Read a YouTube video via Firecrawl. Returns a structured payload
 * compatible with `ExtractedArticle` (defined in plugins/feeds/lib/reader).
 *
 * Errors:
 * - YouTubeError NO_VIDEO_ID — URL didn't match any known YouTube shape
 * - YouTubeError NO_TRANSCRIPT — Firecrawl scrape succeeded but no
 *   `## Transcript` section in the markdown (captionless videos)
 * - FirecrawlError MISSING_API_KEY / AUTH / RATE_LIMIT / etc — propagated
 *   from the underlying scrape call
 */
export async function readYouTubeViaFirecrawl(
  url: string,
  deps?: { scrapeImpl?: typeof scrape; fetchOembedImpl?: typeof fetchOembed },
): Promise<YouTubeArticle> {
  const videoId = extractVideoId(url);
  if (!videoId) {
    throw new YouTubeError(`could not extract video ID from URL: ${url}`, "NO_VIDEO_ID");
  }
  // Normalize to canonical watch URL — Firecrawl's YouTube handler keys on this shape.
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const scrapeImpl = deps?.scrapeImpl ?? scrape;
  const fetchOembedImpl = deps?.fetchOembedImpl ?? fetchOembed;

  // YouTube intermittently serves Firecrawl an "Error 401" shell page with no
  // transcript section; stealth proxy + waitFor gets captions most tries.
  const MAX_ATTEMPTS = 3;
  let transcript: string | null = null;
  let durationSeconds: number | undefined;
  let sawRealPageWithoutTranscript = false;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !transcript; attempt++) {
    let scraped;
    try {
      scraped = await scrapeImpl(watchUrl, {
        formats: ["markdown"],
        onlyMainContent: true,
        proxy: "stealth",
        waitFor: 5000,
        maxAge: 0, // v2 caches ~2 days by default; a cached bad page would defeat retries
      });
    } catch (e) {
      if (attempt === MAX_ATTEMPTS) throw e;
      console.warn(
        `[firecrawl:youtube] attempt ${attempt}/${MAX_ATTEMPTS} for ${videoId} scrape error: ${e instanceof Error ? e.message : String(e)}`,
      );
      continue;
    }
    if (!scraped.markdown) {
      if (attempt === MAX_ATTEMPTS) {
        throw new FirecrawlError("scrape returned no markdown body", "BAD_RESPONSE");
      }
      continue;
    }
    const extracted = extractTranscriptFromMarkdown(scraped.markdown);
    transcript = extracted?.text ?? null;
    durationSeconds =
      scrapedDurationSeconds(scraped.markdown, scraped.metadata) ?? durationSeconds ?? extracted?.durationSeconds;
    if (!transcript) {
      const isErrorShell = scraped.markdown.trimStart().startsWith("Error 401");
      if (!isErrorShell) sawRealPageWithoutTranscript = true;
      console.warn(
        `[firecrawl:youtube] attempt ${attempt}/${MAX_ATTEMPTS} for ${videoId}: ` +
          (isErrorShell ? "YouTube 401 shell page (transient)" : "no Transcript section"),
      );
      // A real YouTube watch page without captions will not gain a transcript on retry.
      if (!isErrorShell) break;
    }
  }
  if (!transcript) {
    throw new YouTubeError(
      sawRealPageWithoutTranscript
        ? `no transcript available for video ${videoId}`
        : `YouTube blocked all ${MAX_ATTEMPTS} Firecrawl attempts for video ${videoId}`,
      "NO_TRANSCRIPT",
    );
  }

  const meta = await fetchOembedImpl(videoId);
  const excerpt = transcript.slice(0, 200).replace(/\s+/g, " ").trim();
  return {
    title: meta.title,
    byline: meta.author,
    source: "youtube.com",
    body: transcript,
    excerpt,
    length: transcript.length,
    ...(durationSeconds ? { durationSeconds } : {}),
  };
}
