/**
 * Feeds API — subscribe / unsubscribe / list per agent.
 *
 *   GET    /api/feeds?agent=<slug>           — list agent's subscriptions
 *   POST   /api/feeds  { agentSlug, url, priority?, mode?, favorite?, watch_mode? }
 *     — subscribe, resolve URL, and seed items
 *   PATCH  /api/feeds  { agentSlug, feedId, favorite?, priority?, mode?, watch_mode? }
 *     — update per-agent subscription state
 *   DELETE /api/feeds?agent=<slug>&feedId=<id>  — unsubscribe
 *
 * Admin-only for v1 — feeds are managed by the operator. Per-user agent
 * authorship is enforced by the agent's scope (shared vs user); a follow-up
 * can relax this to "owner of the agent" once the UI exposes it.
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { canAccessAgentForFeeds, requireFeedsRead } from "@/lib/feeds-auth";
import {
  listAgentFeeds,
  subscribeAgentToUrl,
  unsubscribeAgent,
  getFeedByUrl,
  updateAgentFeed,
  assertFeedMode,
} from "@/lib/feeds";
import { isWatchMode, type WatchMode } from "@/lib/feed-watch-schema";
import { videoWatchEnabled } from "@/plugins/feeds/lib/watch-flag";
import { resolveAgent, normalizeAgentSlug } from "@/lib/agents";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireFeedsRead(session);
  if (denied) return denied;

  const url = new URL(request.url);
  const agentParam = url.searchParams.get("agent");
  if (!agentParam) return Response.json({ error: "Missing ?agent=<slug>" }, { status: 400 });
  const agent = resolveAgent(agentParam);
  if (!agent || !canAccessAgentForFeeds(agent, session)) {
    return Response.json({ error: `Unknown agent: ${agentParam}` }, { status: 404 });
  }

  return Response.json({ agentSlug: agent.slug, feeds: listAgentFeeds(agent.slug) });
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json()) as {
    agentSlug?: string;
    url?: string;
    priority?: number;
    favorite?: boolean;
    mode?: "read" | "display";
    watch_mode?: WatchMode;
  };
  // watch_mode is ignored while feeds.video_watch is off.
  if (!videoWatchEnabled()) delete body.watch_mode;
  if (!body.agentSlug || !body.url) {
    return Response.json(
      { error: "Body must include agentSlug and url" },
      { status: 400 },
    );
  }
  if (body.mode !== undefined) {
    try {
      assertFeedMode(body.mode);
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 400 },
      );
    }
  }
  if (body.favorite !== undefined && typeof body.favorite !== "boolean") {
    return Response.json({ error: "favorite must be a boolean" }, { status: 400 });
  }
  if (body.watch_mode !== undefined && !isWatchMode(body.watch_mode)) {
    return Response.json({ error: "watch_mode must be 'never', 'auto', or 'always'" }, { status: 400 });
  }
  const agent = resolveAgent(body.agentSlug);
  if (!agent) {
    return Response.json(
      { error: `Unknown agent: ${body.agentSlug}` },
      { status: 404 },
    );
  }

  try {
    const result = await subscribeAgentToUrl({
      agentSlug: agent.slug,
      inputUrl: body.url,
      priority: body.priority,
      favorite: body.favorite,
      mode: body.mode,
      watchMode: body.watch_mode,
    });
    return Response.json(
      {
        ok: true,
        feed: result.feed,
        agentFeed: result.agentFeed,
        feedTitle: result.parsed.title,
        itemsSeeded: result.itemsInserted,
        alreadySubscribed: result.alreadySubscribed,
      },
      { status: result.alreadySubscribed ? 200 : 201 },
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return Response.json({ ok: false, error: message }, { status: 400 });
  }
}

export async function PATCH(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json()) as {
    agentSlug?: string;
    feedId?: number;
    favorite?: boolean;
    priority?: number;
    mode?: "read" | "display";
    watch_mode?: WatchMode;
  };
  // watch_mode is ignored while feeds.video_watch is off.
  if (!videoWatchEnabled()) delete body.watch_mode;
  if (!body.agentSlug || !Number.isInteger(body.feedId)) {
    return Response.json(
      { error: "Body must include agentSlug and feedId" },
      { status: 400 },
    );
  }
  if (
    body.favorite === undefined &&
    body.priority === undefined &&
    body.mode === undefined &&
    body.watch_mode === undefined
  ) {
    return Response.json({ error: "No feed fields to update" }, { status: 400 });
  }
  if (body.favorite !== undefined && typeof body.favorite !== "boolean") {
    return Response.json({ error: "favorite must be a boolean" }, { status: 400 });
  }
  if (body.watch_mode !== undefined && !isWatchMode(body.watch_mode)) {
    return Response.json({ error: "watch_mode must be 'never', 'auto', or 'always'" }, { status: 400 });
  }
  const agent = resolveAgent(body.agentSlug);
  if (!agent) {
    return Response.json({ error: `Unknown agent: ${body.agentSlug}` }, { status: 404 });
  }
  try {
    const feed = updateAgentFeed({
      agentSlug: agent.slug,
      feedId: body.feedId!,
      favorite: body.favorite,
      priority: body.priority,
      mode: body.mode,
      watchMode: body.watch_mode,
    });
    if (!feed) {
      return Response.json({ error: "Agent feed subscription not found" }, { status: 404 });
    }
    return Response.json({ ok: true, feed });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
}

export async function DELETE(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const url = new URL(request.url);
  const agentSlug = url.searchParams.get("agent");
  const feedIdParam = url.searchParams.get("feedId");
  const feedUrl = url.searchParams.get("feedUrl");

  if (!agentSlug || (!feedIdParam && !feedUrl)) {
    return Response.json(
      { error: "Missing ?agent=<slug> and ?feedId=<id> or ?feedUrl=<url>" },
      { status: 400 },
    );
  }

  let feedId: number | null = null;
  if (feedIdParam) {
    feedId = parseInt(feedIdParam, 10);
    if (Number.isNaN(feedId)) {
      return Response.json({ error: "Invalid feedId" }, { status: 400 });
    }
  } else if (feedUrl) {
    const f = getFeedByUrl(feedUrl);
    if (!f) return Response.json({ error: "Feed not found by URL" }, { status: 404 });
    feedId = f.id;
  }

  const canonicalSlug = resolveAgent(agentSlug)?.slug ?? normalizeAgentSlug(agentSlug);
  const result = unsubscribeAgent({ agentSlug: canonicalSlug, feedId: feedId! });
  return Response.json({ ok: true, removed: result.removed });
}
