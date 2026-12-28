import { ensureAdhocFeedItem, findCachedItemByUrl, setFeedItemContent } from "@/lib/feeds";
import { applyDepth } from "./depth";
import { fetchAndExtract, ReaderError, type ReadDepth } from "./reader";
import { coverageNote, type WatchParam } from "./watch-decision";
import { isYouTubeVideoUrl } from "./watch-candidates";

function packRead(sliced: ReturnType<typeof applyDepth>) {
  return {
    depth: sliced.depth,
    truncated: sliced.truncated,
    body: sliced.body,
    ...(sliced.depth !== sliced.depthRequested
      ? { depth_requested: sliced.depthRequested }
      : {}),
  };
}

type ReadOutcome = {
  result:
    | {
        ok: true;
        url: string;
        depth: ReadDepth;
        truncated: boolean;
        body: string;
        depth_requested?: ReadDepth;
        title: string;
        byline: string;
        source: string;
        excerpt: string;
        full_length: number;
        cached: boolean;
      }
    | { ok: false; url: string; depth: ReadDepth; error: string; code: string };
  /** Full transcript/body for the watch step; never returned to the model. */
  fullText: string | null;
  durationSeconds: number | null;
};

async function readTranscriptOrArticle({
  url,
  requested,
  force,
}: {
  url: string;
  requested: ReadDepth;
  force?: boolean;
}): Promise<ReadOutcome> {
  if (!force) {
    const cached = findCachedItemByUrl(url);
    if (cached?.content_text && cached.content_quality !== "paywalled") {
      const sliced = applyDepth(cached.content_text, requested);
      return {
        result: {
          ok: true as const,
          url,
          ...packRead(sliced),
          title: cached.title || "Untitled",
          byline: cached.author || "",
          source: safeHost(url),
          excerpt: cached.summary || "",
          full_length: cached.content_text.length,
          cached: true,
        },
        fullText: cached.content_text,
        durationSeconds: cached.media_duration_seconds ?? null,
      };
    }
  }

  try {
    const article = await fetchAndExtract(url, { allowTreg: true });

    // Persist so repeat reads are cache hits and the read shows up in
    // history/migrations. Non-fatal: serving the content still wins.
    try {
      const itemId = ensureAdhocFeedItem({ url, title: article.title });
      setFeedItemContent(itemId, {
        text: article.body,
        markdown: article.bodyMarkdown,
        quality: article.paywalled ? "paywalled" : article.quality,
        wordCount: article.wordCount,
        durationSeconds: article.durationSeconds ?? null,
      });
    } catch (persistErr) {
      console.warn(
        `[feeds:read_url] cache persist failed for ${url}: ${persistErr instanceof Error ? persistErr.message : String(persistErr)}`,
      );
    }

    const sliced = applyDepth(article.body, requested);
    return {
      result: {
        ok: true as const,
        url,
        ...packRead(sliced),
        title: article.title,
        byline: article.byline,
        source: article.source,
        excerpt: article.excerpt,
        full_length: article.length,
        cached: false,
      },
      fullText: article.body,
      durationSeconds: article.durationSeconds ?? null,
    };
  } catch (e) {
    const code = e instanceof ReaderError ? e.code : "UNKNOWN";
    const message = e instanceof Error ? e.message : String(e);
    return {
      result: { ok: false as const, url, depth: requested, error: message, code },
      fullText: null,
      durationSeconds: null,
    };
  }
}

export async function readUrlDirect({
  url,
  depth,
  force,
  agentSlug,
  watch,
  signal,
}: {
  url: string;
  depth?: ReadDepth;
  force?: boolean;
  agentSlug?: string | null;
  watch?: WatchParam;
  /** Cancels a watch in flight (the chat turn or HTTP request ending). */
  signal?: AbortSignal;
}) {
  // Default to the full text. The old 'read' default meant a long video
  // or article got summarised from its opening.
  const requested: ReadDepth = depth || "deep";
  const { result: read, fullText, durationSeconds } = await readTranscriptOrArticle({
    url,
    requested,
    force,
  });
  if (!isYouTubeVideoUrl(url)) return read;
  const { videoWatchEnabled } = await import("./watch-flag");
  if (!videoWatchEnabled()) return read;

  const { watchForChat } = await import("./watching");
  const watched = await watchForChat({
    agentSlug,
    url,
    param: watch,
    transcript: fullText,
    title: read.ok ? read.title : null,
    durationSeconds,
    signal,
  });
  const didWatch = Boolean(watched?.watched);
  const coverage = coverageNote({
    transcript: read.ok,
    watched: didWatch,
    reason: didWatch ? undefined : watched?.reason,
  });

  if (read.ok) {
    return { ...read, transcript_available: true, watch: watched, coverage };
  }
  if (didWatch) {
    // No transcript, but the watch covered it — the description is the content.
    const description = watched?.description || "";
    return {
      ok: true as const,
      url,
      depth: requested,
      truncated: false,
      body: description,
      title: watched?.title || "",
      byline: "",
      source: "youtube.com",
      excerpt: "",
      full_length: description.length,
      cached: watched?.status === "cached",
      transcript_available: false,
      transcript_error: read.error,
      watch: { ...watched, description: undefined },
      coverage,
    };
  }
  return { ...read, transcript_available: false, watch: watched, coverage };
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}
