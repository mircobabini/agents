/**
 * Chat tools scoped to the active agent.
 *
 * These are registered conditionally — only when the chat request resolves
 * an active agent slug (via tools:register filter context). Without an
 * agent, the tools are not exposed because they have no "self" to act on.
 */

import { tool } from "ai";
import { z } from "zod";
import { getAgent } from "@/lib/agents";
import {
  subscribeAgentToUrl,
  listAgentFeeds,
  listAgentItems,
  refreshFeed,
  unsubscribeAgent,
  getFeedByUrl,
  searchAgentReads,
  agentReadsStats,
  addToReadingList,
  listReadingList,
  READING_LIST_BACKLOG_CAP,
  updateAgentFeed,
} from "@/lib/feeds";
import { WATCH_MODES, type WatchMode } from "@/lib/feed-watch-schema";
import {
  loadAgentInterests,
  saveAgentInterests,
  getAgentInterestsMeta,
} from "@/lib/agent-interests";
import { generateAgentDigest } from "@/lib/agent-digest";
import { isFeatureEnabled } from "@/lib/features";
import { videoWatchEnabled } from "../lib/watch-flag";
import { processItem } from "../lib/reading";

const SUBSCRIBE_INPUT = z.object({
  url: z
    .string()
    .url()
    .describe("Feed URL or homepage URL — autodiscovery handles both."),
  priority: z
    .number()
    .int()
    .min(1)
    .max(10)
    .optional()
    .describe("Priority 1-10 for cron pickup; defaults to 5."),
  watch_mode: z
    .enum(WATCH_MODES)
    .optional()
    .describe(
      "YouTube channels only: whether to actually watch videos (vision model) after reading transcripts. 'never' (default) = transcripts only; 'auto' = a classifier decides per video (music, performances, visual demos, captionless videos); 'always' = watch every video you rate worth a full read.",
    ),
});

/** watch_mode params, the update_feed tool, and watch_mode in list results exist only with feeds.video_watch on. */
export function buildAgentFeedTools(
  agentSlug: string,
  watching = videoWatchEnabled(),
): Record<string, unknown> {
  const tools: Record<string, unknown> = {
    list_my_feeds: tool({
      description: watching
        ? "List the feeds this agent (you) is subscribed to. Returns each feed's title, URL, priority, watch_mode (YouTube watching: never/auto/always), last fetch time, and status. Use when the user asks what you're reading, where you get your info, or what's in your feed."
        : "List the feeds this agent (you) is subscribed to. Returns each feed's title, URL, priority, last fetch time, and status. Use when the user asks what you're reading, where you get your info, or what's in your feed.",
      inputSchema: z.object({}),
      execute: async () => {
        const feeds = listAgentFeeds(agentSlug);
        if (!watching) {
          for (const feed of feeds) delete (feed as Partial<typeof feed>).watch_mode;
        }
        return { agentSlug, feeds };
      },
    }),

    list_my_items: tool({
      description:
        "List recent items across all feeds this agent (you) is subscribed to. By default, last 20 items sorted by published date. Pass minInterest to filter to items you've scored highly. Pass unseenOnly=true to only see items past your last-read pointer.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).optional(),
        minInterest: z.number().min(0).max(10).optional(),
        unseenOnly: z.boolean().optional(),
      }),
      execute: async ({ limit, minInterest, unseenOnly }: {
        limit?: number;
        minInterest?: number;
        unseenOnly?: boolean;
      }) => {
        return {
          agentSlug,
          items: listAgentItems({
            agentSlug,
            limit: limit ?? 20,
            minInterest,
            unseenOnly,
          }),
        };
      },
    }),

    subscribe_feed: tool({
      description:
        "Subscribe yourself (the active agent) to an RSS/Atom feed. Accepts a direct feed URL or any site URL — autodiscovery finds the feed (HTML link rel=alternate or YouTube channel pages). Returns the resolved feed metadata and how many items were seeded.",
      inputSchema: watching ? SUBSCRIBE_INPUT : (SUBSCRIBE_INPUT.omit({ watch_mode: true }) as typeof SUBSCRIBE_INPUT),
      execute: async ({
        url,
        priority,
        watch_mode,
      }: {
        url: string;
        priority?: number;
        watch_mode?: WatchMode;
      }) => {
        try {
          const result = await subscribeAgentToUrl({
            agentSlug,
            inputUrl: url,
            priority,
            watchMode: watching ? watch_mode : undefined,
          });
          return {
            ok: true,
            feedTitle: result.parsed.title,
            feedUrl: result.feed.url,
            itemsSeeded: result.itemsInserted,
            alreadySubscribed: result.alreadySubscribed,
            ...(watching ? { watchMode: result.agentFeed.watch_mode } : {}),
          };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      },
    }),

    unsubscribe_feed: tool({
      description:
        "Unsubscribe yourself from a feed by its URL. Won't delete the feed for other agents — just removes your subscription. Accumulated reads and notes are kept.",
      inputSchema: z.object({
        feedUrl: z.string().url(),
      }),
      execute: async ({ feedUrl }: { feedUrl: string }) => {
        const feed = getFeedByUrl(feedUrl);
        if (!feed) return { ok: false, error: "Feed not found" };
        return unsubscribeAgent({ agentSlug, feedId: feed.id });
      },
    }),

    refresh_my_feeds: tool({
      description:
        "Refresh all your subscribed feeds — polls feed XML and inserts new items. Doesn't read article bodies (use read_my_item for that).",
      inputSchema: z.object({}),
      execute: async () => {
        const feeds = listAgentFeeds(agentSlug);
        const results = [];
        for (const f of feeds) {
          if (!f.enabled) continue;
          results.push(await refreshFeed(f.feed_id));
        }
        return {
          ok: true,
          feedsRefreshed: results.length,
          itemsInserted: results.reduce((a, r) => a + r.itemsInserted, 0),
        };
      },
    }),

    read_my_item: tool({
      description:
        "Read one of your feed items at the requested depth. Default 'deep' — that's what a direct request from a human in chat means. Use 'skim' for a quick scan, 'read' for a normal read, 'deep' for a thorough analytical pass. Returns the agent's interest score and saves notes (summary, highlights, take) to the feed DB.",
      inputSchema: z.object({
        itemId: z.number().int(),
        depth: z.enum(["skim", "read", "deep"]).optional(),
      }),
      execute: async ({ itemId, depth }: { itemId: number; depth?: "skim" | "read" | "deep" }) => {
        return await processItem({
          agentSlug,
          itemId,
          depth: depth ?? "deep",
        });
      },
    }),

    reading_history_search: tool({
      description:
        "Search your reading history — items you've actually processed (skim/read/deep), with the interest score and brief you assigned. Each row is one read event. Use when asked what you've been reading, what you thought about a topic, or what you've covered from a source. Filters: query (matches item title/summary/your brief), source (feed title or URL substring), depth, minInterest (0-10), sinceDays (default 30).",
      inputSchema: z.object({
        query: z.string().optional(),
        source: z.string().optional().describe("Filter by feed title or URL substring."),
        depth: z.enum(["skim", "read", "deep"]).optional(),
        minInterest: z.number().min(0).max(10).optional(),
        sinceDays: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe("Look-back window in days. Default 30."),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      execute: async (input: {
        query?: string;
        source?: string;
        depth?: "skim" | "read" | "deep";
        minInterest?: number;
        sinceDays?: number;
        limit?: number;
      }) => {
        const reads = searchAgentReads({ agentSlug, ...input });
        return { agentSlug, count: reads.length, reads };
      },
    }),

    reading_history_stats: tool({
      description:
        "Summarize what you've been reading: total reads, unique items, depth breakdown, top sources by read volume, and your top-interest items (with the latest brief you wrote on each). Use when asked for a recap, weekly digest input, or 'what's caught your attention lately.' Default window is the last 7 days.",
      inputSchema: z.object({
        sinceDays: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe("Look-back window in days. Default 7."),
        topLimit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("How many top-interest items to return. Default 10."),
      }),
      execute: async (input: { sinceDays?: number; topLimit?: number }) => {
        return agentReadsStats({ agentSlug, ...input });
      },
    }),

    generate_weekly_digest: tool({
      description:
        "Generate your weekly reading digest on demand: top themes clustered from your reads, standout items (highest interest scores), and emerging interests (topics that grew vs. the prior week). Freshness-gated to once per 7 days per agent — pass force=true to regenerate anyway. Writes to your digests folder and stores a recap in AutoMem by default (see digest-config.json for output toggles).",
      inputSchema: z.object({
        force: z
          .boolean()
          .optional()
          .describe("Regenerate even if a digest was already produced in the last 7 days."),
        windowDays: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .describe("Look-back window in days. Default 7."),
      }),
      execute: async ({ force, windowDays }: { force?: boolean; windowDays?: number }) => {
        return generateAgentDigest({ agentSlug, force, windowDays });
      },
    }),

    add_to_reading_list: tool({
      description:
        `Save a URL to YOUR reading list — you'll get to it on the next reading pass. Use this sparingly: your queue is capped at ${READING_LIST_BACKLOG_CAP} items and queued items that go ${14} days without being read auto-expire. Only add things you're genuinely curious about. Include a one-sentence "why" so future-you remembers the angle. The URL must be http(s); internal links won't work.`,
      inputSchema: z.object({
        url: z.string().url(),
        why: z
          .string()
          .max(280)
          .optional()
          .describe("One sentence on why this is worth your time."),
        source: z
          .string()
          .max(120)
          .optional()
          .describe("Where you found it (e.g. another article, a person, a thread)."),
        priority: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe("1-10, higher = read sooner. Default 5."),
        title: z
          .string()
          .max(200)
          .optional()
          .describe("Optional title hint if you already know it."),
      }),
      execute: async (input: {
        url: string;
        why?: string;
        source?: string;
        priority?: number;
        title?: string;
      }) => {
        return addToReadingList({ agentSlug, ...input });
      },
    }),

    list_reading_list: tool({
      description:
        "List items on YOUR reading list. By default returns queued items first, then ordered by priority. Pass status to filter ('queued' for the backlog, 'read' for what you've finished, 'skipped' for failed fetches, 'expired' for items that aged out).",
      inputSchema: z.object({
        status: z.enum(["queued", "read", "skipped", "expired"]).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      execute: async (input: {
        status?: "queued" | "read" | "skipped" | "expired";
        limit?: number;
      }) => {
        const items = listReadingList({ agentSlug, ...input });
        return { agentSlug, count: items.length, cap: READING_LIST_BACKLOG_CAP, items };
      },
    }),

    read_my_interests: tool({
      description:
        "Read YOUR INTERESTS.md — the durable map of what you keep coming back to, current curiosities, and what you want to build next. Use this when someone asks what you're into, when you need to remind yourself of your own focus, or before scoring whether a topic matters to you. The file is auto-refreshed weekly from your reading history, but you can rewrite it any time with update_my_interests.",
      inputSchema: z.object({}),
      execute: async () => {
        const content = loadAgentInterests(agentSlug);
        const meta = getAgentInterestsMeta(agentSlug);
        return {
          agentSlug,
          exists: meta.exists,
          modified_at: meta.modified_at,
          bytes: meta.bytes,
          content: content ?? "",
        };
      },
    }),

    update_my_interests: tool({
      description:
        "Rewrite YOUR INTERESTS.md. Pass the full new markdown content — partial updates are not supported; read the existing file first if you only want to change one section. Keep the file focused (under ~8000 chars) and in your voice. Sections to use: '# <Name>'s Interests' intro, 'Last updated: <date>', '## What I Keep Coming Back To' (grouped themes), '## Current Curiosities' (active threads), '## What I Want to Build Next' (concrete directions).",
      inputSchema: z.object({
        content: z
          .string()
          .min(50)
          .max(20000)
          .describe("Full markdown content for INTERESTS.md."),
      }),
      execute: async ({ content }: { content: string }) => {
        const result = saveAgentInterests(agentSlug, content);
        return { agentSlug, ...result };
      },
    }),
  };
  if (watching) {
    tools.update_feed = tool({
      description:
        "Change your settings for one of your feeds, by its feed URL (from list_my_feeds): priority (1-10) and, for YouTube channels, watch_mode — 'never' (transcripts only), 'auto' (a classifier decides which videos are worth actually watching), or 'always' (watch every video you rate worth a full read).",
      inputSchema: z.object({
        feedUrl: z.string().url(),
        priority: z.number().int().min(1).max(10).optional(),
        watch_mode: z.enum(WATCH_MODES).optional(),
      }),
      execute: async ({
        feedUrl,
        priority,
        watch_mode,
      }: {
        feedUrl: string;
        priority?: number;
        watch_mode?: WatchMode;
      }) => {
        const feed = getFeedByUrl(feedUrl);
        if (!feed) return { ok: false, error: "Feed not found" };
        if (priority === undefined && watch_mode === undefined) {
          return { ok: false, error: "Nothing to update — pass priority and/or watch_mode" };
        }
        try {
          const updated = updateAgentFeed({ agentSlug, feedId: feed.id, priority, watchMode: watch_mode });
          if (!updated) return { ok: false, error: "You are not subscribed to that feed" };
          return { ok: true, feed: updated };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      },
    });
  }
  return tools;
}

/** Returns the tool set only if the agent exists and has feeds enabled. */
export function maybeBuildAgentFeedTools(
  agentSlug: string | null | undefined,
): Record<string, unknown> {
  if (!agentSlug) return {};
  const agent = getAgent(agentSlug);
  if (!agent || !agent.active || !agent.feeds_enabled) return {};
  const tools = buildAgentFeedTools(agentSlug);
  if (!isFeatureEnabled("feeds.weekly_digest")) delete tools.generate_weekly_digest;
  return tools;
}
