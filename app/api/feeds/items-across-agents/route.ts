/**
 * Aggregate recent items across all feeds_enabled active agents.
 * For each item, return the highest interest score across all agents
 * and which agents have engaged with it. Used by the dashboard widget
 * card so feeds surface from every agent, not just one.
 *
 *   GET /api/feeds/items-across-agents?limit=30&minInterest=5
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { getDb } from "@/lib/db";

type Row = {
  id: number;
  title: string | null;
  url: string;
  feed_title: string | null;
  published_at: string | null;
  max_interest: number | null;
  top_agent_slug: string | null;
  top_agent_name: string | null;
  top_agent_emoji: string | null;
  agent_count: number;
};

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const url = new URL(request.url);
  const limit = parseInt(url.searchParams.get("limit") || "30", 10);
  const minInterestParam = url.searchParams.get("minInterest");
  const minInterest = minInterestParam ? parseFloat(minInterestParam) : 0;

  // For each feed_item that any feeds_enabled active agent is subscribed to,
  // pick the agent with the highest interest score and bubble that up.
  // Items with no reads from any agent show max_interest = NULL.
  const rows = getDb()
    .prepare(
      `WITH agent_pool AS (
         SELECT slug, name, emoji FROM agents WHERE active = 1 AND feeds_enabled = 1
       ),
       item_pool AS (
         SELECT DISTINCT fi.id
           FROM feed_items fi
           JOIN agent_feeds af ON af.feed_id = fi.feed_id
           JOIN agent_pool ap ON ap.slug = af.agent_slug
          WHERE af.enabled = 1
       ),
       per_item_scores AS (
         SELECT ar.feed_item_id, ar.agent_slug, MAX(ar.interest_score) AS interest
           FROM agent_reads ar
           JOIN agent_pool ap ON ap.slug = ar.agent_slug
          WHERE ar.feed_item_id IN (SELECT id FROM item_pool)
          GROUP BY ar.feed_item_id, ar.agent_slug
       ),
       top_per_item AS (
         SELECT pis.feed_item_id, pis.agent_slug, pis.interest,
                ROW_NUMBER() OVER (PARTITION BY pis.feed_item_id ORDER BY pis.interest DESC) AS rn,
                COUNT(*) OVER (PARTITION BY pis.feed_item_id) AS agent_count
           FROM per_item_scores pis
       )
       SELECT fi.id, fi.title, fi.url, fi.published_at,
              f.title AS feed_title,
              tpi.interest AS max_interest,
              tpi.agent_slug AS top_agent_slug,
              ap.name AS top_agent_name,
              ap.emoji AS top_agent_emoji,
              COALESCE(tpi.agent_count, 0) AS agent_count
         FROM feed_items fi
         JOIN feeds f ON f.id = fi.feed_id
         LEFT JOIN top_per_item tpi ON tpi.feed_item_id = fi.id AND tpi.rn = 1
         LEFT JOIN agent_pool ap ON ap.slug = tpi.agent_slug
        WHERE fi.id IN (SELECT id FROM item_pool)
          AND (tpi.interest IS NULL OR tpi.interest >= ?)
        ORDER BY tpi.interest DESC NULLS LAST, fi.published_at DESC NULLS LAST
        LIMIT ?`,
    )
    .all(minInterest, limit) as Row[];

  return Response.json({ items: rows });
}
