/**
 * Feed items API — list items for an agent, mark read, ensure content.
 *
 *   GET  /api/feeds/items?agent=<slug>&limit=N&unseen=1&minInterest=N&maxInterest=N&since=<ISO|Nd>&q=...&view=all|agents|favorites|reading-list
 *                       &cursorPublishedAt=ISO&cursorId=N
 *     — Paginated. Returns { items, nextCursor }. nextCursor is null when
 *       the server has nothing further past the requested page.
 *   POST /api/feeds/items  { agentSlug, itemId, depth, ensureContent? }
 *     — record a read event, advance the agent_feed_state pointer,
 *       optionally lazy-fetch content_text via read_url engine
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { canAccessAgentForFeeds, requireFeedsRead } from "@/lib/feeds-auth";
import {
  listAgentItems,
  recordRead,
  ensureItemContent,
  getFeedItem,
  type AgentItemsCursor,
} from "@/lib/feeds";
import { getAgent } from "@/lib/agents";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireFeedsRead(session);
  if (denied) return denied;

  const url = new URL(request.url);
  const agentSlug = url.searchParams.get("agent");
  if (!agentSlug) return Response.json({ error: "Missing ?agent=<slug>" }, { status: 400 });
  const agent = getAgent(agentSlug);
  if (!agent || !canAccessAgentForFeeds(agent, session)) {
    return Response.json({ error: `Unknown agent: ${agentSlug}` }, { status: 404 });
  }

  const limit = parseInt(url.searchParams.get("limit") || "50", 10);
  const unseenOnly = url.searchParams.get("unseen") === "1";
  const minInterestParam = url.searchParams.get("minInterest");
  const minInterest = minInterestParam ? parseFloat(minInterestParam) : undefined;
  const maxInterestParam = url.searchParams.get("maxInterest");
  const maxInterest = maxInterestParam ? parseFloat(maxInterestParam) : undefined;
  // since accepts an ISO timestamp or a relative "Nd"/"Nh" window.
  const sinceParam = url.searchParams.get("since") || "";
  let since: string | undefined;
  const rel = /^(\d+)([dh])$/.exec(sinceParam);
  if (rel) {
    const ms = parseInt(rel[1], 10) * (rel[2] === "d" ? 86400000 : 3600000);
    since = new Date(Date.now() - ms).toISOString();
  } else if (sinceParam && !Number.isNaN(Date.parse(sinceParam))) {
    since = new Date(sinceParam).toISOString();
  }
  const query = url.searchParams.get("q") || undefined;
  const viewParam = url.searchParams.get("view") || "all";
  if (!["all", "agents", "favorites", "reading-list"].includes(viewParam)) {
    return Response.json({ error: "Invalid view" }, { status: 400 });
  }
  const view = viewParam as "all" | "agents" | "favorites" | "reading-list";

  // Cursor params: cursorId is required when present; cursorPublishedAt may
  // be omitted (cursor sitting in the NULL-dated tail). Defensive parsing —
  // a malformed cursor falls back to first-page (no cursor).
  const cursorIdRaw = url.searchParams.get("cursorId");
  let cursor: AgentItemsCursor | null = null;
  if (cursorIdRaw) {
    const cursorId = parseInt(cursorIdRaw, 10);
    if (!Number.isNaN(cursorId)) {
      cursor = {
        beforePublishedAt: url.searchParams.get("cursorPublishedAt") || null,
        beforeId: cursorId,
      };
    }
  }

  const items = listAgentItems({
    agentSlug,
    limit,
    unseenOnly,
    minInterest,
    maxInterest,
    since,
    query,
    view,
    cursor,
  });
  // nextCursor is the tuple of the last returned item. If the page was
  // short (server had fewer than `limit` items left), no more pages exist.
  const last = items[items.length - 1];
  const nextCursor: AgentItemsCursor | null =
    items.length === limit && last
      ? { beforePublishedAt: last.published_at ?? null, beforeId: last.id }
      : null;
  return Response.json({ agentSlug, items, nextCursor });
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json()) as {
    agentSlug?: string;
    itemId?: number;
    depth?: "skim" | "read" | "deep";
    ensureContent?: boolean;
  };
  if (!body.agentSlug || !body.itemId) {
    return Response.json({ error: "Body must include agentSlug and itemId" }, { status: 400 });
  }
  if (!getAgent(body.agentSlug)) {
    return Response.json({ error: `Unknown agent: ${body.agentSlug}` }, { status: 404 });
  }
  const item = getFeedItem(body.itemId);
  if (!item) return Response.json({ error: `Unknown item: ${body.itemId}` }, { status: 404 });

  const depth = body.depth || "read";
  let content: Awaited<ReturnType<typeof ensureItemContent>> | null = null;
  let contentError: string | null = null;
  if (body.ensureContent !== false) {
    try {
      content = await ensureItemContent(body.itemId);
    } catch (e) {
      contentError = e instanceof Error ? e.message : String(e);
    }
  }

  recordRead({ agentSlug: body.agentSlug, feedItemId: body.itemId, readMode: depth });

  return Response.json({
    ok: true,
    item: getFeedItem(body.itemId),
    depth,
    content,
    contentError,
  });
}
