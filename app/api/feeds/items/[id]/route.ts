/**
 * Item detail — full content + all reads + all notes for an item, scoped
 * to a single agent's perspective.
 *
 *   GET /api/feeds/items/<id>?agent=<slug>
 *     — returns item with lazily fetched text/metadata, source name/state, reads, and notes
 */

import { getApiSession } from "@/lib/api-auth";
import { canAccessAgentForFeeds, canManageFeeds, requireFeedsRead } from "@/lib/feeds-auth";
import { getAgent } from "@/lib/agents";
import {
  deriveSourceName,
  ensureItemContent,
  getAgentFeed,
  getFeedItem,
  getLatestItemFeature,
  getReadingListItem,
  itemOrigin,
  listAgentNotes,
  getFeed,
  resolveSourceState,
} from "@/lib/feeds";
import { getDb } from "@/lib/db";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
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

  const { id } = await params;
  const itemId = parseInt(id, 10);
  if (Number.isNaN(itemId)) {
    return Response.json({ error: "Invalid item id" }, { status: 400 });
  }
  let item = getFeedItem(itemId);
  if (!item) return Response.json({ error: "Item not found" }, { status: 404 });

  const feed = getFeed(item.feed_id);
  const agentFeed = getAgentFeed(agentSlug, item.feed_id);
  const readingList = getReadingListItem(agentSlug, itemId);
  const reads = getDb()
    .prepare(
      `SELECT id, read_mode, interest_score, surprise_score, brief, read_at
         FROM agent_reads
        WHERE agent_slug = ? AND feed_item_id = ?
        ORDER BY read_at DESC`,
    )
    .all(agentSlug, itemId);
  const notes = listAgentNotes({ agentSlug, limit: 50 }).filter(
    (n) => n.feed_item_id === itemId,
  );
  // Read-only viewers may only inspect items belonging to that agent's feeds, reads, reading list, or notes.
  if (!canManageFeeds(session) && !agentFeed && !readingList && reads.length === 0 && notes.length === 0) {
    return Response.json({ error: "Item not found" }, { status: 404 });
  }

  const origin = itemOrigin(feed?.url ?? "");
  // Display-mode items are never read by the pipeline; fetch text on first open.
  if (!item.content_text && agentFeed?.mode === "display") {
    try {
      await ensureItemContent(item.id);
      item = getFeedItem(itemId) ?? item;
    } catch {}
  }
  if (item.content_quality === "good" && (
    (item.content_text && !item.content_markdown) ||
    (item.content_text && !item.title) ||
    (origin !== "feed" && item.site_name === null)
  )) {
    try {
      await ensureItemContent(item.id, { refreshMarkdown: true });
      item = getFeedItem(itemId) ?? item;
    } catch {}
  }
  const featured = getLatestItemFeature(agentSlug, item.url);
  const sourceState = resolveSourceState({
    agentSlug,
    itemUrl: item.url,
    finalUrl: item.final_url,
    origin,
    feedId: item.feed_id,
    agentFeed,
  });

  return Response.json({
    item,
    origin,
    sourceName: deriveSourceName({
      origin,
      feed_title: feed?.title ?? null,
      site_name: item.site_name,
      final_url: item.final_url,
      url: item.url,
    }),
    feed,
    agentFeed,
    featured,
    readingList,
    sourceState,
    reads,
    notes,
  });
}
