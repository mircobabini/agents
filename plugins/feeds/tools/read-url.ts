/**
 * read_url tool — single engine for reading articles, used by chat
 * (user says "agent, read this URL") and by the feed fetcher (when an
 * agent reads an unseen feed item).
 *
 * Cache-first: previously-read URLs are served from feed_items.content_text
 * (any feed — subscriptions, reading list, prior ad-hoc reads) unless
 * force=true. Fresh reads persist into the internal ad-hoc feed.
 *
 * Returns extracted article content at the requested depth (skim/read/deep).
 * Default is deep (full body). `read` on anything over 5k promotes to deep.
 *
 * With the feeds.video_watch flag on, YouTube URLs may also be watched
 * (vision model) as the active agent — see plugins/feeds/lib/watching.ts. The
 * result's `watch` + `coverage` fields say whether a watch actually happened.
 */

import { tool } from "ai";
import { z } from "zod";
import { readUrlDirect } from "../lib/read-url";
import type { ReadDepth } from "../lib/reader";
import type { WatchParam } from "../lib/watch-decision";
import { videoWatchEnabled } from "../lib/watch-flag";

export const READ_URL_DESCRIPTION =
  "Fetch a URL and return its article content. Uses Mozilla Readability to strip navigation, ads, and boilerplate, with a Firecrawl fallback for bot-blocked sites and YouTube transcript support. Cache-first: a URL read before is served from the database without re-fetching (pass force=true to bypass). Returns the FULL article or video transcript by default, including long posts and multi-hour videos. Use depth='deep' for anything you are summarising. depth='read' on a body over 5k is promoted to deep so you never summarise from a head slice. 'skim' is a glance. If the result carries a [TRUNCATED] marker you have not seen the rest — say so rather than guessing or filling the gap from web search. Returns title, byline, source host, and body. Errors are returned as { ok: false, error, code } — do not throw the model into a retry loop.";

export const READ_URL_WATCH_DESCRIPTION =
  "YouTube: the transcript is the default. A real watch (a vision model sees the frames and hears the audio) runs only when it adds something — this channel's subscription setting, or a cheap classifier for music videos, performances, visual demos, and captionless videos. The word \"watch\" in the user's message is NOT a reason to force one. The result's `watch` and `coverage` fields say whether a watch actually happened; never claim you watched or listened to a video unless watch.watched is true.";

const baseInput = {
  url: z
    .string()
    .url()
    .describe("The URL to fetch and read."),
  depth: z
    .enum(["skim", "read", "deep"])
    .optional()
    .describe(
      "'deep' = the entire article or transcript (DEFAULT — use it for anything you are summarising). 'read' on a body over 5k is promoted to deep. 'skim' = a glance.",
    ),
  force: z
    .boolean()
    .optional()
    .describe(
      "Bypass the cache and re-fetch. Use when the page may have changed since last read, or a cached copy looks broken/stale.",
    ),
};

const watchInput = z
  .enum(["auto", "force", "never"])
  .optional()
  .describe(
    "YouTube only. 'auto' (DEFAULT) = decide from the subscription setting or the watch classifier. 'force' = always watch — use ONLY when the user explicitly asks about the visuals, the sound/music, or what's on screen, or when there is no transcript and the user wants the video covered anyway. 'never' = transcript only. A saved earlier watch is returned instead of re-watching. Forced and chat watches are capped per agent per hour.",
  );

/** read_url as the active agent; the watch param and description only exist with feeds.video_watch on. */
export function buildReadUrlTool(agentSlug?: string | null, watching = videoWatchEnabled()) {
  if (!watching) {
    return tool({
      description: READ_URL_DESCRIPTION,
      inputSchema: z.object(baseInput),
      execute: async ({ url, depth, force }: { url: string; depth?: ReadDepth; force?: boolean }) =>
        readUrlDirect({ url, depth, force }),
    });
  }
  return tool({
    description: `${READ_URL_DESCRIPTION} ${READ_URL_WATCH_DESCRIPTION}`,
    inputSchema: z.object({ ...baseInput, watch: watchInput }),
    execute: async (
      {
        url,
        depth,
        force,
        watch,
      }: {
        url: string;
        depth?: ReadDepth;
        force?: boolean;
        watch?: WatchParam;
      },
      options?: { abortSignal?: AbortSignal },
    ) => readUrlDirect({ url, depth, force, agentSlug, watch, signal: options?.abortSignal }),
  });
}
