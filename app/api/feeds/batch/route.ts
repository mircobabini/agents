/**
 * Batched first-page load for the Feeds tab — subs + items for many agents
 * in ONE request instead of one request per agent.
 *
 *   GET /api/feeds/batch?agents=<slug,slug,...>&limit=N&minInterest=N&q=...&unseen=1
 *     → { agents: [{ slug, subs, items, nextCursor }] }
 *
 * The Feeds tab selects every feeds-enabled agent by default, so the old
 * per-agent fan-out fired 2 requests x N agents on every open. Those serialize
 * on the single Node thread (better-sqlite3 is synchronous) and saturate the
 * browser's per-host connection cap, stalling unrelated clicks until they
 * drain. Folding them into one request keeps a single auth/capability check and
 * frees the connection pool; the per-agent shape is preserved so the client's
 * existing merge + per-agent paging logic is unchanged.
 *
 * Pagination stays per-agent: each agent's nextCursor is returned, and
 * /api/feeds/items?agent=<slug> still serves "load more" for one agent.
 */

import { getApiSession } from "@/lib/api-auth";
import { canAccessAgentForFeeds, requireFeedsRead } from "@/lib/feeds-auth";
import {
  listAgentFeeds,
  listAgentItems,
  type AgentItemsCursor,
} from "@/lib/feeds";
import { getAgent } from "@/lib/agents";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireFeedsRead(session);
  if (denied) return denied;

  const url = new URL(request.url);
  const agentsParam = url.searchParams.get("agents");
  if (!agentsParam) {
    return Response.json({ error: "Missing ?agents=<slug,slug>" }, { status: 400 });
  }
  const slugs = agentsParam.split(",").map((s) => s.trim()).filter(Boolean);

  const limit = parseInt(url.searchParams.get("limit") || "50", 10);
  const unseenOnly = url.searchParams.get("unseen") === "1";
  const minInterestParam = url.searchParams.get("minInterest");
  const minInterest = minInterestParam ? parseFloat(minInterestParam) : undefined;
  const query = url.searchParams.get("q") || undefined;

  const agents = slugs
    .filter((slug) => canAccessAgentForFeeds(getAgent(slug), session)) // drop unknown or inaccessible slugs
    .map((slug) => {
      const subs = listAgentFeeds(slug);
      const items = listAgentItems({ agentSlug: slug, limit, unseenOnly, minInterest, query, cursor: null });
      const last = items[items.length - 1];
      const nextCursor: AgentItemsCursor | null =
        items.length === limit && last
          ? { beforePublishedAt: last.published_at ?? null, beforeId: last.id }
          : null;
      return { slug, subs, items, nextCursor };
    });

  return Response.json({ agents });
}
