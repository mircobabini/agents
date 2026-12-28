/**
 * Refresh feeds — poll feed XML, insert new items.
 *
 *   POST /api/feeds/refresh
 *   Body: { feedId?: number, agentSlug?: string }
 *
 * - feedId  → refresh just that feed
 * - agentSlug → refresh all feeds that agent is subscribed to
 * - neither → refresh every feed any active agent is subscribed to
 *
 * Does NOT fetch article bodies — that's lazy via `read_url` / Step 9.
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import {
  refreshFeed,
  refreshAllSubscribed,
  listAgentFeeds,
} from "@/lib/feeds";
import { getAgent } from "@/lib/agents";
import { randomUUID } from "node:crypto";
import {
  acquireLock,
  lockRetryAfter,
  releaseLock,
} from "@/lib/scheduler/locks";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json().catch(() => ({}))) as {
    feedId?: number;
    agentSlug?: string;
  };
  const owner = `api:${randomUUID()}`;
  if (!acquireLock("feeds:refresh", owner, 300_000)) {
    return Response.json(
      { error: "locked", retryAfter: lockRetryAfter("feeds:refresh") },
      { status: 429 },
    );
  }

  try {
    if (body.feedId) {
      const result = await refreshFeed(body.feedId);
      return Response.json({ ok: true, results: [result] });
    }

    if (body.agentSlug) {
      if (!getAgent(body.agentSlug)) {
        return Response.json(
          { error: `Unknown agent: ${body.agentSlug}` },
          { status: 404 },
        );
      }
      const feeds = listAgentFeeds(body.agentSlug);
      const results = [];
      for (const feed of feeds) {
        if (!feed.enabled) continue;
        results.push(await refreshFeed(feed.feed_id));
      }
      return Response.json({
        ok: true,
        agentSlug: body.agentSlug,
        feedsRefreshed: results.length,
        itemsInserted: results.reduce(
          (total, result) => total + result.itemsInserted,
          0,
        ),
        results,
      });
    }

    const summary = await refreshAllSubscribed();
    return Response.json({ ok: true, ...summary });
  } finally {
    releaseLock("feeds:refresh", owner);
  }
}
