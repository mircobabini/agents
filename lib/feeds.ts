/**
 * Feeds DB layer.
 *
 * Helpers for the feeds / feed_items / agent_feeds / agent_feed_state /
 * agent_reads / agent_notes tables. The plugin's API routes and the
 * cron runner script call these.
 */

import { getDb } from "@/lib/db";
import { getAgent } from "@/lib/agents";
import { resolveFeedUrl, fetchFeed, type ParsedFeed } from "@/plugins/feeds/lib/discover";
import { fetchAndExtract } from "@/plugins/feeds/lib/reader";
import { createHash } from "node:crypto";
import { normalizeItemUrl } from "@/lib/feed-url";
import { DEFAULT_WATCH_MODE, assertWatchMode, type WatchMode } from "@/lib/feed-watch-schema";

export { normalizeItemUrl } from "@/lib/feed-url";

// ─── Types ───

export type DbFeed = {
  id: number;
  url: string;
  title: string | null;
  site_url: string | null;
  feed_type: "rss" | "atom" | "json" | null;
  last_fetched_at: string | null;
  last_status: "ok" | "error" | "empty" | null;
  last_error: string | null;
  last_hash: string | null;
  created_at: string;
  consecutive_errors: number;
  cooldown_until: string | null;
  quarantined: number;
};

export type DbFeedItem = {
  id: number;
  feed_id: number;
  guid: string;
  url: string;
  url_norm: string | null;
  title: string | null;
  author: string | null;
  published_at: string | null;
  summary: string | null;
  content_text: string | null;
  content_markdown: string | null;
  content_html: string | null;
  site_name: string | null;
  final_url: string | null;
  content_quality: "good" | "thin" | "empty" | "paywalled" | null;
  word_count: number | null;
  fetched_at: string;
  content_failures?: number;
  content_error?: string | null;
  media_duration_seconds?: number | null;
};

export type DbAgentFeed = {
  agent_slug: string;
  feed_id: number;
  added_at: string;
  enabled: number;
  priority: number;
  favorite: number;
  mode: FeedMode;
  watch_mode: WatchMode;
};

export type FeedMode = "read" | "display";

export function assertFeedMode(value: unknown): asserts value is FeedMode {
  if (value !== "read" && value !== "display") {
    throw new Error("mode must be 'read' or 'display'");
  }
}

export type DbAgentNote = {
  id: number;
  agent_slug: string;
  feed_item_id: number | null;
  type: "summary" | "highlight" | "take";
  content: string;
  metadata: string | null;
  created_at: string;
};

// ─── Feeds (canonical) ───

export function getFeedByUrl(url: string): DbFeed | null {
  return (
    (getDb().prepare("SELECT * FROM feeds WHERE url = ?").get(url) as DbFeed | undefined) ||
    null
  );
}

export function getFeed(id: number): DbFeed | null {
  return (
    (getDb().prepare("SELECT * FROM feeds WHERE id = ?").get(id) as DbFeed | undefined) ||
    null
  );
}

export function upsertFeed(args: {
  url: string;
  title?: string | null;
  siteUrl?: string | null;
  feedType?: "rss" | "atom" | "json" | null;
}): DbFeed {
  const db = getDb();
  db.prepare(
    `INSERT INTO feeds (url, title, site_url, feed_type)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET
       title = COALESCE(excluded.title, feeds.title),
       site_url = COALESCE(excluded.site_url, feeds.site_url),
       feed_type = COALESCE(excluded.feed_type, feeds.feed_type)`,
  ).run(args.url, args.title ?? null, args.siteUrl ?? null, args.feedType ?? null);
  return getFeedByUrl(args.url)!;
}

// Error-cooldown ladder (minutes): 15m, 30m, then 60 * 2^(n-3)
// doubling, capped at 24h. Quarantine after QUARANTINE_AFTER
// consecutive errors — the feed is skipped until manually re-enabled.
export const QUARANTINE_AFTER = 10;

export function errorCooldownMinutes(consecutiveErrors: number): number {
  if (consecutiveErrors <= 1) return 15;
  if (consecutiveErrors === 2) return 30;
  return Math.min(60 * 2 ** (consecutiveErrors - 3), 1440);
}

export function recordFeedFetch(
  feedId: number,
  status: "ok" | "error" | "empty",
  args: { error?: string | null; hash?: string | null } = {},
): void {
  const db = getDb();
  if (status === "error") {
    const row = db
      .prepare("SELECT consecutive_errors FROM feeds WHERE id = ?")
      .get(feedId) as { consecutive_errors: number } | undefined;
    const errors = (row?.consecutive_errors ?? 0) + 1;
    const cooldownMin = errorCooldownMinutes(errors);
    const quarantine = errors >= QUARANTINE_AFTER;
    if (quarantine) {
      console.warn(`[feeds:health] feed ${feedId} quarantined after ${errors} consecutive errors`);
    }
    db.prepare(
      `UPDATE feeds SET
         last_fetched_at = datetime('now'),
         last_status = 'error',
         last_error = ?,
         consecutive_errors = ?,
         cooldown_until = datetime('now', '+' || ? || ' minutes'),
         quarantined = CASE WHEN ? THEN 1 ELSE quarantined END
       WHERE id = ?`,
    ).run(args.error ?? null, errors, cooldownMin, quarantine ? 1 : 0, feedId);
    return;
  }
  db.prepare(
    `UPDATE feeds SET
       last_fetched_at = datetime('now'),
       last_status = ?,
       last_error = ?,
       last_hash = COALESCE(?, last_hash),
       consecutive_errors = 0,
       cooldown_until = NULL
     WHERE id = ?`,
  ).run(status, args.error ?? null, args.hash ?? null, feedId);
}

/** Whether a feed should be skipped this tick (cooldown active or quarantined). */
export function feedOnCooldown(feed: DbFeed): { skip: boolean; reason?: string } {
  if (feed.quarantined) {
    return { skip: true, reason: `quarantined after ${feed.consecutive_errors} consecutive errors` };
  }
  if (feed.cooldown_until && feed.cooldown_until > new Date().toISOString().slice(0, 19).replace("T", " ")) {
    return { skip: true, reason: `cooldown until ${feed.cooldown_until} (${feed.consecutive_errors} consecutive errors)` };
  }
  return { skip: false };
}

// ─── Feed items ───

export function upsertFeedItem(item: {
  feedId: number;
  guid: string;
  url: string;
  title: string | null;
  author: string | null;
  publishedAt: string | null;
  summary: string | null;
}): { id: number; inserted: boolean } {
  const db = getDb();
  const existing = db
    .prepare("SELECT id FROM feed_items WHERE feed_id = ? AND guid = ?")
    .get(item.feedId, item.guid) as { id: number } | undefined;
  if (existing) return { id: existing.id, inserted: false };
  const result = db
    .prepare(
      `INSERT INTO feed_items (feed_id, guid, url, url_norm, title, author, published_at, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      item.feedId,
      item.guid,
      item.url,
      normalizeItemUrl(item.url),
      item.title,
      item.author,
      item.publishedAt,
      item.summary,
    );
  return { id: Number(result.lastInsertRowid), inserted: true };
}

export function setFeedItemContent(
  itemId: number,
  args: {
    text?: string | null;
    markdown?: string | null;
    html?: string | null;
    quality?: "good" | "thin" | "empty" | "paywalled" | null;
    wordCount?: number | null;
    siteName?: string | null;
    finalUrl?: string | null;
    title?: string | null;
    durationSeconds?: number | null;
  },
): void {
  const hasText = args.text ? 1 : 0;
  getDb()
    .prepare(
      `UPDATE feed_items
         SET title = COALESCE(title, ?),
             content_text = COALESCE(?, content_text),
             content_markdown = COALESCE(?, content_markdown),
             content_html = COALESCE(?, content_html),
             content_quality = COALESCE(?, content_quality),
             word_count = COALESCE(?, word_count),
             site_name = COALESCE(?, site_name),
             final_url = COALESCE(?, final_url),
             media_duration_seconds = COALESCE(?, media_duration_seconds),
             content_failures = CASE WHEN ? THEN 0 ELSE content_failures END,
             content_error = CASE WHEN ? THEN NULL ELSE content_error END
       WHERE id = ?`,
    )
    .run(
      args.title ?? null,
      args.text ?? null,
      args.markdown ?? null,
      args.html ?? null,
      args.quality ?? null,
      args.wordCount ?? null,
      args.siteName ?? null,
      args.finalUrl ?? null,
      args.durationSeconds ?? null,
      hasText,
      hasText,
      itemId,
    );
}

/** Count a failed body/transcript fetch so pipeline passes can stop retrying it. */
export function recordItemContentFailure(itemId: number, error: string): void {
  getDb()
    .prepare(
      `UPDATE feed_items
          SET content_failures = content_failures + 1, content_error = ?
        WHERE id = ?`,
    )
    .run(error.slice(0, 500), itemId);
}

export function getFeedItem(id: number): DbFeedItem | null {
  return (
    (getDb()
      .prepare("SELECT * FROM feed_items WHERE id = ?")
      .get(id) as DbFeedItem | undefined) || null
  );
}

export type DbFeedItemFeature = {
  id: number;
  agent_slug: string;
  url: string;
  url_norm: string;
  title: string | null;
  post_url: string;
  post_title: string | null;
  featured_at: string;
  created_at: string;
};

export type FeedItemFeatureInput = {
  url: string;
  title?: string | null;
  post_url: string;
  post_title?: string | null;
  featured_at: string;
};

export function upsertFeedItemFeatures(args: {
  agentSlug: string;
  features: FeedItemFeatureInput[];
}): { inserted: number; total: number } {
  const db = getDb();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO feed_item_features
       (agent_slug, url, url_norm, title, post_url, post_title, featured_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const update = db.prepare(
    `UPDATE feed_item_features
        SET title = COALESCE(?, title),
            post_title = COALESCE(?, post_title)
      WHERE agent_slug = ? AND url_norm = ? AND post_url = ?`,
  );
  let inserted = 0;
  const run = db.transaction(() => {
    for (const feature of args.features) {
      const urlNorm = normalizeItemUrl(feature.url);
      const result = insert.run(
        args.agentSlug,
        feature.url,
        urlNorm,
        feature.title ?? null,
        feature.post_url,
        feature.post_title ?? null,
        feature.featured_at,
      );
      inserted += result.changes;
      update.run(
        feature.title ?? null,
        feature.post_title ?? null,
        args.agentSlug,
        urlNorm,
        feature.post_url,
      );
    }
  });
  run();
  return { inserted, total: args.features.length };
}

export function listFeedItemFeatures(args: {
  agentSlug: string;
  limit?: number;
}): DbFeedItemFeature[] {
  const limit = Math.min(Math.max(args.limit ?? 100, 1), 500);
  return getDb()
    .prepare(
      `SELECT * FROM feed_item_features
        WHERE agent_slug = ?
        ORDER BY featured_at DESC, id DESC
        LIMIT ?`,
    )
    .all(args.agentSlug, limit) as DbFeedItemFeature[];
}

export function getLatestItemFeature(
  agentSlug: string,
  itemUrl: string,
): Pick<DbFeedItemFeature, "post_url" | "post_title" | "featured_at"> | null {
  return (
    (getDb()
      .prepare(
        `SELECT post_url, post_title, featured_at
           FROM feed_item_features
          WHERE agent_slug = ? AND url_norm = ?
          ORDER BY featured_at DESC, id DESC
          LIMIT 1`,
      )
      .get(agentSlug, normalizeItemUrl(itemUrl)) as
      | Pick<DbFeedItemFeature, "post_url" | "post_title" | "featured_at">
      | undefined) ?? null
  );
}

// ─── Agent subscriptions ───

export type AgentFeedRow = DbAgentFeed & {
  feed_url: string;
  feed_title: string | null;
  site_url: string | null;
  last_fetched_at: string | null;
  last_status: string | null;
};

export function listAgentFeeds(agentSlug: string): AgentFeedRow[] {
  return getDb()
    .prepare(
      `SELECT af.agent_slug, af.feed_id, af.added_at, af.enabled, af.priority,
              af.favorite, af.mode, af.watch_mode,
              f.url AS feed_url, f.title AS feed_title, f.site_url, f.last_fetched_at, f.last_status
         FROM agent_feeds af
         JOIN feeds f ON f.id = af.feed_id
        WHERE af.agent_slug = ?
        ORDER BY af.priority DESC, f.title ASC`,
    )
    .all(agentSlug) as AgentFeedRow[];
}

export function subscribeAgent(args: {
  agentSlug: string;
  feedId: number;
  priority?: number;
  favorite?: boolean;
  mode?: FeedMode;
  watchMode?: WatchMode;
}): { added: boolean } {
  if (args.mode !== undefined) assertFeedMode(args.mode);
  if (args.watchMode !== undefined) assertWatchMode(args.watchMode);
  if (
    args.priority !== undefined &&
    (!Number.isInteger(args.priority) || args.priority < 1 || args.priority > 10)
  ) {
    throw new Error("priority must be an integer from 1 to 10");
  }
  const db = getDb();
  const existing = db
    .prepare("SELECT 1 FROM agent_feeds WHERE agent_slug = ? AND feed_id = ?")
    .get(args.agentSlug, args.feedId);
  if (existing) {
    const updates: string[] = [];
    const vals: unknown[] = [];
    if (args.favorite !== undefined) {
      updates.push("favorite = ?");
      vals.push(args.favorite ? 1 : 0);
    }
    if (args.mode !== undefined) {
      updates.push("mode = ?");
      vals.push(args.mode);
    }
    if (args.watchMode !== undefined) {
      updates.push("watch_mode = ?");
      vals.push(args.watchMode);
    }
    if (updates.length > 0) {
      vals.push(args.agentSlug, args.feedId);
      db.prepare(
        `UPDATE agent_feeds SET ${updates.join(", ")} WHERE agent_slug = ? AND feed_id = ?`,
      ).run(...vals);
    }
    return { added: false };
  }
  db.prepare(
    `INSERT INTO agent_feeds (agent_slug, feed_id, priority, favorite, mode, watch_mode)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    args.agentSlug,
    args.feedId,
    args.priority ?? 5,
    args.favorite ? 1 : 0,
    args.mode ?? "read",
    args.watchMode ?? DEFAULT_WATCH_MODE,
  );
  return { added: true };
}

export function getAgentFeed(agentSlug: string, feedId: number): AgentFeedRow | null {
  return listAgentFeeds(agentSlug).find((feed) => feed.feed_id === feedId) ?? null;
}

/** True when any active agent holds this feed in display mode (reader-only, never read by the pipeline). */
export function isDisplayFeed(feedId: number): boolean {
  const row = getDb()
    .prepare(
      `SELECT 1 FROM agent_feeds af
         JOIN agents a ON a.slug = af.agent_slug
        WHERE af.feed_id = ? AND af.enabled = 1 AND af.mode = 'display' AND a.active = 1
        LIMIT 1`,
    )
    .get(feedId);
  return !!row;
}

const DISPLAY_CONTENT_PER_REFRESH = 10;

export function updateAgentFeed(args: {
  agentSlug: string;
  feedId: number;
  favorite?: boolean;
  priority?: number;
  mode?: FeedMode;
  watchMode?: WatchMode;
}): AgentFeedRow | null {
  if (args.mode !== undefined) assertFeedMode(args.mode);
  if (args.watchMode !== undefined) assertWatchMode(args.watchMode);
  if (
    args.priority !== undefined &&
    (!Number.isInteger(args.priority) || args.priority < 1 || args.priority > 10)
  ) {
    throw new Error("priority must be an integer from 1 to 10");
  }
  const existing = getAgentFeed(args.agentSlug, args.feedId);
  if (!existing) return null;
  const updates: string[] = [];
  const vals: unknown[] = [];
  if (args.favorite !== undefined) {
    updates.push("favorite = ?");
    vals.push(args.favorite ? 1 : 0);
  }
  if (args.priority !== undefined) {
    updates.push("priority = ?");
    vals.push(args.priority);
  }
  if (args.mode !== undefined) {
    updates.push("mode = ?");
    vals.push(args.mode);
  }
  if (args.watchMode !== undefined) {
    updates.push("watch_mode = ?");
    vals.push(args.watchMode);
  }
  if (updates.length > 0) {
    vals.push(args.agentSlug, args.feedId);
    getDb()
      .prepare(
        `UPDATE agent_feeds SET ${updates.join(", ")} WHERE agent_slug = ? AND feed_id = ?`,
      )
      .run(...vals);
  }
  return getAgentFeed(args.agentSlug, args.feedId);
}

export function unsubscribeAgent(args: {
  agentSlug: string;
  feedId: number;
}): { removed: boolean } {
  const result = getDb()
    .prepare(
      `DELETE FROM agent_feeds WHERE agent_slug = ? AND feed_id = ?`,
    )
    .run(args.agentSlug, args.feedId);
  return { removed: result.changes > 0 };
}

// ─── Subscribe by URL (full discovery flow) ───

export async function subscribeAgentToUrl(args: {
  agentSlug: string;
  inputUrl: string;
  priority?: number;
  favorite?: boolean;
  mode?: FeedMode;
  watchMode?: WatchMode;
}): Promise<{
  feed: DbFeed;
  agentFeed: AgentFeedRow;
  parsed: ParsedFeed;
  itemsInserted: number;
  alreadySubscribed: boolean;
}> {
  const agent = getAgent(args.agentSlug);
  if (!agent) throw new Error(`Unknown agent: ${args.agentSlug}`);
  if (!agent.active) throw new Error(`Agent is inactive: ${args.agentSlug}`);

  let resolved;
  try {
    resolved = await resolveFeedUrl(args.inputUrl);
  } catch (error) {
    let input: URL | null = null;
    try {
      input = new URL(args.inputUrl);
    } catch {}
    const canRetry =
      error instanceof Error &&
      "code" in error &&
      error.code === "NO_FEED_FOUND" &&
      input !== null &&
      input.pathname !== "/" &&
      input.pathname !== "";
    if (!canRetry || !input) throw error;
    resolved = await resolveFeedUrl(input.origin);
  }
  const parsed = await fetchFeed(resolved.feedUrl);

  const feed = upsertFeed({
    url: resolved.feedUrl,
    title: parsed.title || null,
    siteUrl: parsed.siteUrl,
    feedType: resolved.kind === "youtube" ? "atom" : "rss",
  });

  // Seed items now so the agent has something to read immediately.
  let inserted = 0;
  for (const item of parsed.items) {
    const r = upsertFeedItem({
      feedId: feed.id,
      guid: item.guid,
      url: item.url,
      title: item.title || null,
      author: item.author,
      publishedAt: item.publishedAt,
      summary: item.summary || null,
    });
    if (r.inserted) inserted++;
  }
  recordFeedFetch(feed.id, parsed.items.length > 0 ? "ok" : "empty", {
    hash: hashFeedItems(parsed),
  });

  const sub = subscribeAgent({
    agentSlug: args.agentSlug,
    feedId: feed.id,
    priority: args.priority,
    favorite: args.favorite,
    mode: args.mode,
    watchMode: args.watchMode,
  });

  return {
    feed,
    agentFeed: getAgentFeed(args.agentSlug, feed.id)!,
    parsed,
    itemsInserted: inserted,
    alreadySubscribed: !sub.added,
  };
}

function hashFeedItems(parsed: ParsedFeed): string {
  const concat = parsed.items.map((i) => i.guid).join("|");
  return createHash("sha1").update(concat).digest("hex").slice(0, 16);
}

// ─── Refresh (poll feed, insert new items, update state) ───

export async function refreshFeed(feedId: number): Promise<{
  feedId: number;
  itemsFetched: number;
  itemsInserted: number;
  status: "ok" | "error" | "empty" | "skipped";
  error?: string;
}> {
  const feed = getFeed(feedId);
  if (!feed) throw new Error(`Unknown feed: ${feedId}`);
  const cooldown = feedOnCooldown(feed);
  if (cooldown.skip) {
    return {
      feedId,
      itemsFetched: 0,
      itemsInserted: 0,
      status: "skipped",
      error: cooldown.reason,
    };
  }
  try {
    const parsed = await fetchFeed(feed.url);
    const hash = hashFeedItems(parsed);
    if (feed.last_hash && feed.last_hash === hash) {
      recordFeedFetch(feedId, parsed.items.length > 0 ? "ok" : "empty", { hash });
      return {
        feedId,
        itemsFetched: parsed.items.length,
        itemsInserted: 0,
        status: parsed.items.length > 0 ? "ok" : "empty",
      };
    }
    let inserted = 0;
    const insertedIds: number[] = [];
    for (const item of parsed.items) {
      const r = upsertFeedItem({
        feedId,
        guid: item.guid,
        url: item.url,
        title: item.title || null,
        author: item.author,
        publishedAt: item.publishedAt,
        summary: item.summary || null,
      });
      if (r.inserted) {
        inserted++;
        insertedIds.push(r.id);
      }
    }
    const status: "ok" | "empty" = parsed.items.length > 0 ? "ok" : "empty";
    recordFeedFetch(feedId, status, { hash });
    // Display feeds skip the read pipeline, so fetch full text at ingest instead.
    if (insertedIds.length > 0 && isDisplayFeed(feedId)) {
      for (const id of insertedIds.slice(0, DISPLAY_CONTENT_PER_REFRESH)) {
        try {
          await ensureItemContent(id);
        } catch {}
      }
    }
    return {
      feedId,
      itemsFetched: parsed.items.length,
      itemsInserted: inserted,
      status,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    recordFeedFetch(feedId, "error", { error: message });
    return {
      feedId,
      itemsFetched: 0,
      itemsInserted: 0,
      status: "error",
      error: message,
    };
  }
}

/** Refresh every distinct feed any active agent is subscribed to. */
export async function refreshAllSubscribed(): Promise<{
  feedsRefreshed: number;
  itemsInserted: number;
  errors: number;
}> {
  const feedIds = getDb()
    .prepare(
      `SELECT DISTINCT af.feed_id AS id
         FROM agent_feeds af
         JOIN agents a ON a.slug = af.agent_slug
        WHERE a.active = 1 AND af.enabled = 1`,
    )
    .all() as Array<{ id: number }>;
  let itemsInserted = 0;
  let errors = 0;
  for (const { id } of feedIds) {
    const r = await refreshFeed(id);
    itemsInserted += r.itemsInserted;
    if (r.status === "error") errors++;
  }
  return { feedsRefreshed: feedIds.length, itemsInserted, errors };
}

// ─── Items query ───

// List item rows omit full content bodies.
export type AgentItemRow = Omit<
  DbFeedItem,
  "content_text" | "content_markdown" | "content_html"
> & {
  feed_title: string | null;
  feed_url: string;
  feed_site_url: string | null;
  feed_mode: FeedMode | null;
  feed_favorite: number | null;
  feed_subscribed: number;
  origin: ItemOrigin;
  reading_list_why: string | null;
  reading_list_source: string | null;
  reading_list_added_at: string | null;
  featured_post_url: string | null;
  featured_post_title: string | null;
  featured_at: string | null;
  source_state: SourceStateValue;
  source_feed_id: number | null;
  seen: number;
  read_count: number;
  max_interest: number | null;
  max_surprise: number | null;
  max_depth: "skim" | "read" | "deep" | null;
  latest_brief: string | null;
  source_name: string;
};

export type ItemOrigin = "feed" | "reading-list" | "adhoc" | "import";
export type SourceStateValue = "favorite" | "subscribed" | "unsubscribed";
export type SourceState = { state: SourceStateValue; feedId: number | null };

type SubscribedSource = { feedId: number; favorite: number };

export function itemOrigin(feedUrl: string): ItemOrigin {
  if (feedUrl === "internal://reading-list") return "reading-list";
  if (feedUrl === "internal://adhoc-reads") return "adhoc";
  if (feedUrl === "internal://tap-import") return "import";
  return "feed";
}

function urlHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function deriveSourceName(row: {
  origin: ItemOrigin;
  feed_title: string | null;
  site_name: string | null;
  final_url: string | null;
  url: string | null;
}): string {
  if (row.origin === "feed") return row.feed_title ?? urlHost(row.url) ?? "";
  return row.site_name?.trim() || urlHost(row.final_url) || urlHost(row.url) || "";
}

function subscribedSourceMap(agentSlug: string): Map<string, SubscribedSource> {
  const sources = new Map<string, SubscribedSource>();
  for (const feed of listAgentFeeds(agentSlug)) {
    const host = urlHost(feed.site_url) ?? urlHost(feed.feed_url);
    if (!host) continue;
    const current = sources.get(host);
    if (!current || feed.favorite > current.favorite) {
      sources.set(host, { feedId: feed.feed_id, favorite: feed.favorite });
    }
  }
  return sources;
}

export function resolveSourceState(args: {
  agentSlug: string;
  itemUrl: string;
  finalUrl?: string | null;
  origin: ItemOrigin;
  feedId: number;
  agentFeed: Pick<DbAgentFeed, "feed_id" | "favorite"> | null;
  sources?: Map<string, SubscribedSource>;
}): SourceState {
  if (args.origin === "feed") {
    if (!args.agentFeed) return { state: "unsubscribed", feedId: null };
    return {
      state: args.agentFeed.favorite ? "favorite" : "subscribed",
      feedId: args.feedId,
    };
  }
  const host = urlHost(args.finalUrl) ?? urlHost(args.itemUrl);
  const source = host
    ? (args.sources ?? subscribedSourceMap(args.agentSlug)).get(host)
    : undefined;
  return source
    ? { state: source.favorite ? "favorite" : "subscribed", feedId: source.feedId }
    : { state: "unsubscribed", feedId: null };
}

/**
 * Cursor for keyset pagination of agent items. Anchors on the
 * (published_at, id) tuple of the last item returned by the previous page.
 * NULL `beforePublishedAt` means the cursor has crossed into the NULL-dated
 * tail (items without a published timestamp), and pagination continues by
 * id only from there.
 */
export type AgentItemsCursor = {
  beforePublishedAt: string | null;
  beforeId: number;
};

function sanitizeFtsQuery(query: string): string {
  return query
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replace(/"/g, '""')}"`)
    .join(" ");
}

/**
 * List items across an agent's subscribed feeds with that agent's reading
 * state. `unseenOnly` filters to items past the agent_feed_state pointer.
 * `minInterest` filters to items the agent has scored >= that value at any depth.
 * `query` searches indexed item text and agent notes, plus feed metadata and briefs.
 * `view` filters by source mode, favorites, or reading-list origin.
 * `cursor` enables keyset pagination on (published_at DESC, id DESC). The
 *   first page is requested with cursor omitted; subsequent pages pass
 *   the (published_at, id) tuple of the previous page's last item.
 */
export function listAgentItems(args: {
  agentSlug: string;
  limit?: number;
  unseenOnly?: boolean;
  minInterest?: number;
  query?: string;
  view?: "all" | "agents" | "favorites" | "reading-list";
  maxInterest?: number;
  since?: string;
  cursor?: AgentItemsCursor | null;
}): AgentItemRow[] {
  const limit = args.limit ?? 50;
  const unseenClause = args.unseenOnly
    ? `AND (afs.last_seen_item_id IS NULL OR fi.id > afs.last_seen_item_id)`
    : "";
  const view = args.view ?? "all";
  // Favorite sources show every post, not just ones the agent has scored.
  const minInterest = view === "favorites" ? undefined : args.minInterest;
  const interestClause =
    minInterest !== undefined
      ? `AND (af.mode = 'display' OR (
            SELECT MAX(interest_score) FROM agent_reads ar
             WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id
          ) >= ?)`
      : "";
  const maxInterest = args.maxInterest;
  // Upper band bound; unscored (display) items never match a max filter.
  const maxInterestClause =
    maxInterest !== undefined
      ? `AND (
            SELECT MAX(interest_score) FROM agent_reads ar
             WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id
          ) <= ?`
      : "";
  const since = args.since?.trim() || "";
  const sinceClause = since ? `AND fi.published_at >= ?` : "";
  const viewClause =
    view === "agents"
      ? "AND af.mode = 'display'"
      : view === "favorites"
        ? "AND af.favorite = 1"
        : view === "reading-list"
          ? "AND f.url = 'internal://reading-list'"
          : "";
  const query = args.query?.trim() || "";
  const ftsQuery = sanitizeFtsQuery(query);
  // FTS covers item text and notes; LIKE remains for unindexed feed metadata and briefs.
  const searchClause = ftsQuery
    ? `AND (
        fi.id IN (SELECT rowid FROM feed_items_fts WHERE feed_items_fts MATCH ?) OR
        fi.id IN (SELECT an.feed_item_id
                    FROM agent_notes_fts
                    JOIN agent_notes an ON an.id = agent_notes_fts.rowid
                   WHERE agent_notes_fts MATCH ? AND an.agent_slug = ?) OR
        f.title LIKE ? OR
        EXISTS (SELECT 1 FROM agent_reads ar
                 WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id
                   AND ar.brief LIKE ?)
       )`
    : query
      ? `AND (fi.title LIKE ? OR fi.summary LIKE ? OR f.title LIKE ? OR
          EXISTS (SELECT 1 FROM agent_reads ar
                   WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id
                     AND ar.brief LIKE ?))`
      : "";
  // Keyset pagination. Three regions in the ordered stream:
  //   1. cursor on a dated item: emit dated items strictly "less than"
  //      the (published_at, id) tuple, then fall through to NULL tail.
  //   2. cursor in the NULL-dated tail: emit NULL-dated items with
  //      id < beforeId only.
  //   3. no cursor: first page, emit everything.
  const cursor = args.cursor;
  const cursorClause = cursor
    ? cursor.beforePublishedAt !== null
      ? `AND (
           (fi.published_at IS NOT NULL AND (
             fi.published_at < ? OR
             (fi.published_at = ? AND fi.id < ?)
           ))
           OR fi.published_at IS NULL
         )`
      : `AND fi.published_at IS NULL AND fi.id < ?`
    : "";
  // 10 base agentSlug placeholders: five read signals, feature, reading list,
  // outer subscription join, inner subscription join, internal-item read guard.
  // The inner id query filters/sorts/limits; enrichment runs on the page only.
  const vals: unknown[] = [
    args.agentSlug,
    args.agentSlug,
    args.agentSlug,
    args.agentSlug,
    args.agentSlug,
    args.agentSlug,
    args.agentSlug,
    args.agentSlug,
    args.agentSlug,
    args.agentSlug,
  ];
  if (minInterest !== undefined) {
    vals.push(args.agentSlug, minInterest);
  }
  if (maxInterest !== undefined) {
    vals.push(args.agentSlug, maxInterest);
  }
  if (since) {
    vals.push(since);
  }
  if (query) {
    const like = `%${query}%`;
    if (ftsQuery) {
      vals.push(ftsQuery, ftsQuery, args.agentSlug, like, args.agentSlug, like);
    } else {
      vals.push(like, like, like, args.agentSlug, like);
    }
  }
  if (cursor) {
    if (cursor.beforePublishedAt !== null) {
      vals.push(cursor.beforePublishedAt, cursor.beforePublishedAt, cursor.beforeId);
    } else {
      vals.push(cursor.beforeId);
    }
  }
  vals.push(limit);
  const rows = getDb()
    .prepare(
      `SELECT fi.id, fi.feed_id, fi.guid, fi.url, fi.url_norm, fi.title, fi.author,
              fi.published_at, fi.summary, fi.content_quality, fi.word_count, fi.fetched_at,
              fi.site_name, fi.final_url,
              f.title AS feed_title,
              f.url AS feed_url,
              f.site_url AS feed_site_url,
              CASE f.url
                WHEN 'internal://reading-list' THEN 'reading-list'
                WHEN 'internal://adhoc-reads' THEN 'adhoc'
                WHEN 'internal://tap-import' THEN 'import'
                ELSE 'feed'
              END AS origin,
              af.mode AS feed_mode,
              af.favorite AS feed_favorite,
              CASE WHEN af.feed_id IS NULL THEN 0 ELSE 1 END AS feed_subscribed,
              arl.why AS reading_list_why,
              arl.source AS reading_list_source,
              arl.added_at AS reading_list_added_at,
              fif.post_url AS featured_post_url,
              fif.post_title AS featured_post_title,
              fif.featured_at,
              CASE WHEN afs.last_seen_item_id IS NOT NULL AND fi.id <= afs.last_seen_item_id THEN 1 ELSE 0 END AS seen,
              (SELECT COUNT(*) FROM agent_reads ar WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id) AS read_count,
              (SELECT MAX(interest_score) FROM agent_reads ar WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id) AS max_interest,
              (SELECT MAX(surprise_score) FROM agent_reads ar WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id) AS max_surprise,
              (SELECT CASE
                  WHEN MAX(CASE WHEN ar.read_mode = 'deep' THEN 1 ELSE 0 END) = 1 THEN 'deep'
                  WHEN MAX(CASE WHEN ar.read_mode = 'read' THEN 1 ELSE 0 END) = 1 THEN 'read'
                  WHEN MAX(CASE WHEN ar.read_mode = 'skim' THEN 1 ELSE 0 END) = 1 THEN 'skim'
                  ELSE NULL END
                FROM agent_reads ar WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id) AS max_depth,
              (SELECT brief FROM agent_reads ar
                WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id AND ar.brief IS NOT NULL
                ORDER BY CASE ar.read_mode WHEN 'deep' THEN 3 WHEN 'read' THEN 2 WHEN 'skim' THEN 1 ELSE 0 END DESC, ar.read_at DESC
                LIMIT 1) AS latest_brief
         FROM feed_items fi
         JOIN feeds f ON f.id = fi.feed_id
         LEFT JOIN feed_item_features fif ON fif.id = (
           SELECT feature.id
             FROM feed_item_features feature
            WHERE feature.agent_slug = ? AND feature.url_norm = fi.url_norm
            ORDER BY feature.featured_at DESC, feature.id DESC
            LIMIT 1
         )
         LEFT JOIN agent_reading_list arl
           ON arl.agent_slug = ? AND arl.feed_item_id = fi.id
         LEFT JOIN agent_feeds af ON af.feed_id = fi.feed_id AND af.agent_slug = ?
         LEFT JOIN agent_feed_state afs ON afs.agent_slug = af.agent_slug AND afs.feed_id = af.feed_id
        WHERE fi.id IN (
          SELECT fi.id
            FROM feed_items fi
            JOIN feeds f ON f.id = fi.feed_id
            LEFT JOIN agent_feeds af ON af.feed_id = fi.feed_id AND af.agent_slug = ?
            LEFT JOIN agent_feed_state afs ON afs.agent_slug = af.agent_slug AND afs.feed_id = af.feed_id
           WHERE ((af.feed_id IS NOT NULL AND af.enabled = 1) OR (
             f.url LIKE 'internal://%' AND EXISTS (
               SELECT 1 FROM agent_reads ar
                WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id
             )
           ))
           ${viewClause} ${unseenClause} ${interestClause} ${maxInterestClause} ${sinceClause} ${searchClause} ${cursorClause}
           ORDER BY fi.published_at DESC NULLS LAST, fi.id DESC
           LIMIT ?
        )
        ORDER BY fi.published_at DESC NULLS LAST, fi.id DESC`,
    )
    .all(...vals) as Array<Omit<AgentItemRow, "source_state" | "source_feed_id" | "source_name">>;
  const sources = subscribedSourceMap(args.agentSlug);
  return rows.map((row) => {
    const source = resolveSourceState({
      agentSlug: args.agentSlug,
      itemUrl: row.url,
      finalUrl: row.final_url,
      origin: row.origin,
      feedId: row.feed_id,
      agentFeed:
        row.feed_subscribed && row.feed_favorite !== null
          ? { feed_id: row.feed_id, favorite: row.feed_favorite }
          : null,
      sources,
    });
    return {
      ...row,
      source_name: deriveSourceName(row),
      source_state: source.state,
      source_feed_id: source.feedId,
    };
  });
}

// ─── Lookup by URL ───

export type FeedItemUrlMatch = {
  id: number;
  title: string | null;
  url: string;
  final_url: string | null;
  feed_id: number;
  feed_title: string | null;
  origin: ItemOrigin;
  agent_slug: string;
  content_quality: DbFeedItem["content_quality"];
  has_content: boolean;
  published_at: string | null;
};

// url_norm keys for a URL: http/https and raw/percent-encoded parens are one.
function urlLookupKeys(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return [];
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return [];
  const rest = normalizeItemUrl(parsed.href).replace(/^https?:\/\//, "");
  const decoded = rest.replace(/%28/gi, "(").replace(/%29/gi, ")");
  const encoded = decoded.replace(/\(/g, "%28").replace(/\)/g, "%29");
  const keys = new Set<string>();
  for (const path of [decoded, encoded]) {
    keys.add(`https://${path}`);
    keys.add(`http://${path}`);
  }
  return [...keys];
}

/**
 * Find the feed item for a URL (matched on url or final_url, normalized),
 * limited to items one of `agentSlugs` can see: a subscribed feed, a read,
 * or its reading list. Earlier agents win, then items with content, subscribed
 * feeds, real (non-internal) feeds, and newest.
 */
export function findFeedItemByUrl(args: {
  url: string;
  agentSlugs: string[];
}): FeedItemUrlMatch | null {
  const keys = urlLookupKeys(args.url);
  if (keys.length === 0 || args.agentSlugs.length === 0) return null;
  const db = getDb();
  const keyPlaceholders = keys.map(() => "?").join(",");
  const byNorm = (
    db
      .prepare(`SELECT id FROM feed_items WHERE url_norm IN (${keyPlaceholders})`)
      .all(...keys) as Array<{ id: number }>
  ).map((row) => row.id);
  const direct = pickScopedUrlMatch(byNorm, args.agentSlugs);
  if (direct) return direct;
  // final_url has no normalized column; prefilter on host with LIKE, then compare keys.
  const host = keys[0].slice("https://".length).split("/")[0].replace(/[\\%_]/g, (c) => `\\${c}`);
  const byFinal = (
    db
      .prepare(
        `SELECT id, final_url FROM feed_items
          WHERE final_url IS NOT NULL
            AND (final_url LIKE ? ESCAPE '\\' OR final_url LIKE ? ESCAPE '\\')`,
      )
      .all(`%://${host}/%`, `%://www.${host}/%`) as Array<{ id: number; final_url: string }>
  )
    .filter((row) => keys.includes(normalizeItemUrl(row.final_url)))
    .map((row) => row.id);
  return pickScopedUrlMatch([...new Set([...byNorm, ...byFinal])], args.agentSlugs);
}

function pickScopedUrlMatch(ids: number[], agentSlugs: string[]): FeedItemUrlMatch | null {
  if (ids.length === 0) return null;
  const db = getDb();
  const placeholders = ids.map(() => "?").join(",");
  for (const agentSlug of agentSlugs) {
    const row = db
      .prepare(
        `SELECT fi.id, fi.title, fi.url, fi.final_url, fi.feed_id, fi.content_quality,
                fi.published_at, f.title AS feed_title, f.url AS feed_url,
                (fi.content_markdown IS NOT NULL OR fi.content_text IS NOT NULL) AS has_content
           FROM feed_items fi
           JOIN feeds f ON f.id = fi.feed_id
           LEFT JOIN agent_feeds af
             ON af.feed_id = fi.feed_id AND af.agent_slug = ? AND af.enabled = 1
          WHERE fi.id IN (${placeholders})
            AND (af.feed_id IS NOT NULL
              OR EXISTS (SELECT 1 FROM agent_reads ar
                          WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id)
              OR EXISTS (SELECT 1 FROM agent_reading_list arl
                          WHERE arl.agent_slug = ? AND arl.feed_item_id = fi.id))
          ORDER BY has_content DESC, af.feed_id IS NOT NULL DESC,
                   CASE WHEN f.url LIKE 'internal://%' THEN 1 ELSE 0 END, fi.id DESC
          LIMIT 1`,
      )
      .get(agentSlug, ...ids, agentSlug, agentSlug) as
      | (Omit<FeedItemUrlMatch, "origin" | "agent_slug" | "has_content"> & {
          feed_url: string;
          has_content: number;
        })
      | undefined;
    if (!row) continue;
    const { feed_url, has_content, ...rest } = row;
    return {
      ...rest,
      origin: itemOrigin(feed_url),
      agent_slug: agentSlug,
      has_content: Boolean(has_content),
    };
  }
  return null;
}

// ─── Read events ───

export function recordRead(args: {
  agentSlug: string;
  feedItemId: number;
  readMode: "skim" | "read" | "deep";
}): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_reads (agent_slug, feed_item_id, read_mode) VALUES (?, ?, ?)`,
  ).run(args.agentSlug, args.feedItemId, args.readMode);

  // Advance the agent_feed_state pointer.
  const feed = db
    .prepare("SELECT feed_id FROM feed_items WHERE id = ?")
    .get(args.feedItemId) as { feed_id: number } | undefined;
  if (!feed) return;

  db.prepare(
    `INSERT INTO agent_feed_state (agent_slug, feed_id, last_seen_item_id, last_run_at, items_processed)
     VALUES (?, ?, ?, datetime('now'), 1)
     ON CONFLICT(agent_slug, feed_id) DO UPDATE SET
       last_seen_item_id = CASE
         WHEN agent_feed_state.last_seen_item_id IS NULL OR ? > agent_feed_state.last_seen_item_id
           THEN ?
         ELSE agent_feed_state.last_seen_item_id
       END,
       last_run_at = datetime('now'),
       items_processed = agent_feed_state.items_processed + 1`,
  ).run(
    args.agentSlug,
    feed.feed_id,
    args.feedItemId,
    args.feedItemId,
    args.feedItemId,
  );
}

/**
 * Ensure feed_items content renditions are populated and return the full article.
 *
 * Pass `force: true` to re-fetch everything, or `refreshMarkdown: true` to
 * backfill missing markdown and source metadata on otherwise cached items.
 */
export async function ensureItemContent(
  itemId: number,
  opts: { force?: boolean; refreshMarkdown?: boolean } = {},
): Promise<{
  body: string;
  bodyMarkdown: string;
  title: string;
  cached: boolean;
  quality?: "good" | "thin" | "empty" | "paywalled";
  paywalled?: boolean;
  wordCount?: number;
  reason?: string;
}> {
  const item = getFeedItem(itemId);
  if (!item) throw new Error(`Unknown feed item: ${itemId}`);
  if (
    item.content_text &&
    !opts.force &&
    !(
      opts.refreshMarkdown &&
      (!item.content_markdown ||
        !item.title ||
        (item.site_name === null && item.final_url === null))
    )
  ) {
    return {
      body: item.content_text,
      bodyMarkdown: item.content_markdown ?? item.content_text,
      title: item.title || "",
      cached: true,
      quality: item.content_quality ?? undefined,
      paywalled: item.content_quality === "paywalled",
      wordCount: item.word_count ?? undefined,
    };
  }
  if (!item.url) {
    throw new Error(`Feed item ${itemId} has no URL`);
  }
  let article: Awaited<ReturnType<typeof fetchAndExtract>>;
  try {
    article = await fetchAndExtract(item.url);
  } catch (error) {
    try {
      recordItemContentFailure(itemId, error instanceof Error ? error.message : String(error));
    } catch {}
    throw error;
  }
  const storedQuality = article.paywalled ? "paywalled" : article.quality;
  setFeedItemContent(itemId, {
    text: article.body,
    markdown: article.bodyMarkdown,
    quality: storedQuality,
    wordCount: article.wordCount,
    siteName: article.siteName || null,
    finalUrl: article.finalUrl || null,
    title: article.title || null,
    durationSeconds: article.durationSeconds ?? null,
  });
  return {
    body: article.body,
    bodyMarkdown: article.bodyMarkdown,
    title: article.title,
    cached: false,
    quality: article.quality,
    paywalled: article.paywalled,
    wordCount: article.wordCount,
    reason: article.reason,
  };
}

// ─── Notes ───

export function saveNote(args: {
  agentSlug: string;
  feedItemId: number | null;
  type: "summary" | "highlight" | "take";
  content: string;
  metadata?: Record<string, unknown> | null;
}): DbAgentNote {
  const db = getDb();
  const result = db
    .prepare(
      `INSERT INTO agent_notes (agent_slug, feed_item_id, type, content, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      args.agentSlug,
      args.feedItemId,
      args.type,
      args.content,
      args.metadata ? JSON.stringify(args.metadata) : null,
    );
  return db
    .prepare("SELECT * FROM agent_notes WHERE id = ?")
    .get(Number(result.lastInsertRowid)) as DbAgentNote;
}

export type AgentNoteRow = DbAgentNote & {
  item_title: string | null;
  item_url: string | null;
  feed_title: string | null;
};

export function listAgentNotes(args: {
  agentSlug: string;
  type?: "summary" | "highlight" | "take";
  limit?: number;
}): AgentNoteRow[] {
  const limit = args.limit ?? 100;
  const conditions = ["n.agent_slug = ?"];
  const vals: unknown[] = [args.agentSlug];
  if (args.type) {
    conditions.push("n.type = ?");
    vals.push(args.type);
  }
  vals.push(limit);
  return getDb()
    .prepare(
      `SELECT n.*,
              fi.title AS item_title, fi.url AS item_url,
              f.title AS feed_title
         FROM agent_notes n
         LEFT JOIN feed_items fi ON fi.id = n.feed_item_id
         LEFT JOIN feeds f ON f.id = fi.feed_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY n.created_at DESC
        LIMIT ?`,
    )
    .all(...vals) as AgentNoteRow[];
}

// ─── Reading list (per-agent queued URLs) ───
//
// LLMs can add URLs to their own reading list while chatting or reading.
// The same cron that runs skim/read/deep passes drains the queue, fetching
// each URL through the existing reading pipeline so the result lands in
// agent_reads + agent_notes like any feed item.
//
// Three light levers keep the queue from exploding:
//   1. Hard cap per agent (default 50 queued items) — addToReadingList
//      rejects further adds until the agent works through the backlog.
//   2. Tool description tells the LLM the queue is finite.
//   3. Items queued >14 days without being read auto-expire on the cron
//      sweep so a stuck queue can self-heal.

export const READING_LIST_BACKLOG_CAP = 50;
export const READING_LIST_EXPIRE_DAYS = 14;
export const READING_LIST_FEED_URL = "internal://reading-list";
const READING_LIST_FEED_TITLE = "Reading List";

let readingListFeedIdCache: number | null = null;

/** True when this feed_item was created via the reading-list pseudo-feed (not a real RSS sub). */
export function isReadingListFeedItem(feedItemId: number): boolean {
  const row = getDb()
    .prepare(
      `SELECT f.url AS url
         FROM feed_items fi
         JOIN feeds f ON f.id = fi.feed_id
        WHERE fi.id = ?`,
    )
    .get(feedItemId) as { url: string } | undefined;
  return row?.url === READING_LIST_FEED_URL;
}

function getReadingListFeedId(): number {
  if (readingListFeedIdCache !== null) return readingListFeedIdCache;
  const db = getDb();
  const existing = db
    .prepare("SELECT id FROM feeds WHERE url = ?")
    .get(READING_LIST_FEED_URL) as { id: number } | undefined;
  if (existing) {
    readingListFeedIdCache = existing.id;
    return existing.id;
  }
  const insert = db
    .prepare(
      `INSERT INTO feeds (url, title, site_url, feed_type, last_status)
       VALUES (?, ?, NULL, 'rss', 'ok')`,
    )
    .run(READING_LIST_FEED_URL, READING_LIST_FEED_TITLE);
  readingListFeedIdCache = Number(insert.lastInsertRowid);
  return readingListFeedIdCache;
}

// ─── Ad-hoc read cache ───
//
// Chat read_url calls persist their result so repeat reads of the same URL
// are served from the DB (and show up in read history / step-3 migrations).
// Ad-hoc URLs that don't belong to any subscribed feed land in an internal
// catch-all feed, same pattern as the reading list.

const ADHOC_FEED_URL = "internal://adhoc-reads";
const ADHOC_FEED_TITLE = "Ad-hoc Reads";

let adhocFeedIdCache: number | null = null;

function getAdhocFeedId(): number {
  if (adhocFeedIdCache !== null) return adhocFeedIdCache;
  const db = getDb();
  const existing = db
    .prepare("SELECT id FROM feeds WHERE url = ?")
    .get(ADHOC_FEED_URL) as { id: number } | undefined;
  if (existing) {
    adhocFeedIdCache = existing.id;
    return existing.id;
  }
  const insert = db
    .prepare(
      `INSERT INTO feeds (url, title, site_url, feed_type, last_status)
       VALUES (?, ?, NULL, 'rss', 'ok')`,
    )
    .run(ADHOC_FEED_URL, ADHOC_FEED_TITLE);
  adhocFeedIdCache = Number(insert.lastInsertRowid);
  return adhocFeedIdCache;
}

/**
 * Find any feed_item for this URL that already has a usable cached body —
 * regardless of which feed it came in through (subscribed feed, reading
 * list, or a prior ad-hoc read).
 */
export function findCachedItemByUrl(url: string): DbFeedItem | null {
  return (
    (getDb()
      .prepare(
        `SELECT * FROM feed_items
          WHERE url = ? AND content_text IS NOT NULL AND content_text != ''
          ORDER BY id DESC LIMIT 1`,
      )
      .get(url) as DbFeedItem | undefined) || null
  );
}

/** Look up or create an ad-hoc feed_item for a chat-read URL. */
export function ensureAdhocFeedItem(args: {
  url: string;
  title?: string | null;
}): number {
  const db = getDb();
  // Reuse an existing item for this URL from ANY feed before creating an
  // ad-hoc row, so feed items and ad-hoc reads share one content cache.
  const existing = db
    .prepare("SELECT id FROM feed_items WHERE url = ? ORDER BY id ASC LIMIT 1")
    .get(args.url) as { id: number } | undefined;
  if (existing) return existing.id;
  const feedId = getAdhocFeedId();
  const inserted = db
    .prepare(
      `INSERT INTO feed_items (feed_id, guid, url, url_norm, title, published_at, fetched_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
    )
    .run(feedId, args.url, args.url, normalizeItemUrl(args.url), args.title ?? null);
  return Number(inserted.lastInsertRowid);
}

/** Look up an existing reading-list feed_item for the URL, or insert one. */
function ensureReadingListFeedItem(args: {
  url: string;
  title?: string | null;
  summary?: string | null;
}): number {
  const db = getDb();
  const feedId = getReadingListFeedId();
  const existing = db
    .prepare("SELECT id FROM feed_items WHERE feed_id = ? AND guid = ?")
    .get(feedId, args.url) as { id: number } | undefined;
  if (existing) return existing.id;
  const inserted = db
    .prepare(
      `INSERT INTO feed_items (feed_id, guid, url, url_norm, title, summary, published_at, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
    )
    .run(
      feedId,
      args.url,
      args.url,
      normalizeItemUrl(args.url),
      args.title ?? null,
      args.summary ?? null,
    );
  return Number(inserted.lastInsertRowid);
}

export type DbAgentReadingList = {
  id: number;
  agent_slug: string;
  url: string;
  source: string | null;
  why: string | null;
  priority: number;
  status: "queued" | "read" | "skipped" | "expired";
  added_at: string;
  added_in_thread_id: string | null;
  processed_at: string | null;
  feed_item_id: number | null;
  skip_reason: string | null;
};

export function getReadingListItem(
  agentSlug: string,
  feedItemId: number,
): DbAgentReadingList | null {
  return (
    (getDb()
      .prepare(
        `SELECT * FROM agent_reading_list
          WHERE agent_slug = ? AND feed_item_id = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .get(agentSlug, feedItemId) as DbAgentReadingList | undefined) ?? null
  );
}

export type AddToReadingListResult =
  | {
      ok: true;
      id: number;
      feedItemId: number;
      alreadyQueued: boolean;
      /** True when a skipped/expired row was flipped back to queued. */
      requeued?: boolean;
      status?: "queued" | "read" | "skipped" | "expired";
      queueDepth: number;
      remainingCap: number;
    }
  | { ok: false; error: string; queueDepth?: number; remainingCap?: number };

export function addToReadingList(args: {
  agentSlug: string;
  url: string;
  why?: string | null;
  source?: string | null;
  priority?: number;
  title?: string | null;
  addedInThreadId?: string | null;
}): AddToReadingListResult {
  const url = args.url.trim();
  if (!url) return { ok: false, error: "url is required" };
  // Reject obviously-bad shapes early — internal:// URLs, javascript: links,
  // etc. We only want fetchable HTTP/HTTPS resources.
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, error: "Only http(s) URLs can be added to the reading list." };
  }

  const db = getDb();
  const queued = db
    .prepare(
      "SELECT COUNT(*) AS n FROM agent_reading_list WHERE agent_slug = ? AND status = 'queued'",
    )
    .get(args.agentSlug) as { n: number };

  // Dedup: one row per agent+url. queued/read stay as-is; skipped/expired can
  // be re-opened so an explicit re-add (gateway/chat) is not a silent no-op.
  const existing = db
    .prepare(
      "SELECT id, status, feed_item_id FROM agent_reading_list WHERE agent_slug = ? AND url = ?",
    )
    .get(args.agentSlug, url) as
    | { id: number; status: string; feed_item_id: number | null }
    | undefined;

  if (existing) {
    const feedItemId =
      existing.feed_item_id ?? ensureReadingListFeedItem({ url, title: args.title });

    if (existing.status === "queued" || existing.status === "read") {
      return {
        ok: true,
        id: existing.id,
        feedItemId,
        alreadyQueued: existing.status === "queued",
        status: existing.status,
        queueDepth: queued.n,
        remainingCap: Math.max(0, READING_LIST_BACKLOG_CAP - queued.n),
      };
    }

    // skipped / expired → requeue if there's room
    if (queued.n >= READING_LIST_BACKLOG_CAP) {
      return {
        ok: false,
        error: `Your reading list is full (${queued.n}/${READING_LIST_BACKLOG_CAP}). Work through what's queued first.`,
        queueDepth: queued.n,
        remainingCap: 0,
      };
    }

    const priority = Math.min(Math.max(args.priority ?? 5, 1), 10);
    db.prepare(
      `UPDATE agent_reading_list
          SET status = 'queued',
              priority = ?,
              why = COALESCE(?, why),
              source = COALESCE(?, source),
              added_in_thread_id = COALESCE(?, added_in_thread_id),
              feed_item_id = ?,
              processed_at = NULL,
              skip_reason = NULL,
              added_at = datetime('now')
        WHERE id = ?`,
    ).run(
      priority,
      args.why ?? null,
      args.source ?? null,
      args.addedInThreadId ?? null,
      feedItemId,
      existing.id,
    );

    return {
      ok: true,
      id: existing.id,
      feedItemId,
      alreadyQueued: false,
      requeued: true,
      status: "queued",
      queueDepth: queued.n + 1,
      remainingCap: Math.max(0, READING_LIST_BACKLOG_CAP - queued.n - 1),
    };
  }

  if (queued.n >= READING_LIST_BACKLOG_CAP) {
    return {
      ok: false,
      error: `Your reading list is full (${queued.n}/${READING_LIST_BACKLOG_CAP}). Work through what's queued first.`,
      queueDepth: queued.n,
      remainingCap: 0,
    };
  }

  const priority = Math.min(Math.max(args.priority ?? 5, 1), 10);
  const feedItemId = ensureReadingListFeedItem({ url, title: args.title });
  const inserted = db
    .prepare(
      `INSERT INTO agent_reading_list
         (agent_slug, url, source, why, priority, added_in_thread_id, feed_item_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      args.agentSlug,
      url,
      args.source ?? null,
      args.why ?? null,
      priority,
      args.addedInThreadId ?? null,
      feedItemId,
    );

  return {
    ok: true,
    id: Number(inserted.lastInsertRowid),
    feedItemId,
    alreadyQueued: false,
    status: "queued",
    queueDepth: queued.n + 1,
    remainingCap: Math.max(0, READING_LIST_BACKLOG_CAP - queued.n - 1),
  };
}

export function listReadingList(args: {
  agentSlug: string;
  status?: "queued" | "read" | "skipped" | "expired";
  limit?: number;
}): DbAgentReadingList[] {
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
  const conditions = ["agent_slug = ?"];
  const vals: unknown[] = [args.agentSlug];
  if (args.status) {
    conditions.push("status = ?");
    vals.push(args.status);
  }
  vals.push(limit);
  return getDb()
    .prepare(
      `SELECT * FROM agent_reading_list
        WHERE ${conditions.join(" AND ")}
        ORDER BY status = 'queued' DESC, priority DESC, added_at
        LIMIT ?`,
    )
    .all(...vals) as DbAgentReadingList[];
}

export function pickReadingListBatch(args: {
  agentSlug: string;
  limit: number;
}): DbAgentReadingList[] {
  return getDb()
    .prepare(
      `SELECT * FROM agent_reading_list
        WHERE agent_slug = ? AND status = 'queued'
        ORDER BY priority DESC, added_at
        LIMIT ?`,
    )
    .all(args.agentSlug, Math.max(args.limit, 0)) as DbAgentReadingList[];
}

export function markReadingListProcessed(args: {
  id: number;
  status: "read" | "skipped" | "expired";
  feedItemId?: number;
  skipReason?: string;
}): void {
  getDb()
    .prepare(
      `UPDATE agent_reading_list
          SET status = ?, processed_at = datetime('now'),
              feed_item_id = COALESCE(?, feed_item_id),
              skip_reason = ?
        WHERE id = ?`,
    )
    .run(args.status, args.feedItemId ?? null, args.skipReason ?? null, args.id);
}

/** Expire queued items older than READING_LIST_EXPIRE_DAYS. */
export function expireOldReadingList(): number {
  const result = getDb()
    .prepare(
      `UPDATE agent_reading_list
          SET status = 'expired', processed_at = datetime('now'),
              skip_reason = ?
        WHERE status = 'queued'
          AND added_at < datetime('now', ?)`,
    )
    .run(`auto-expired after ${READING_LIST_EXPIRE_DAYS}d`, `-${READING_LIST_EXPIRE_DAYS} days`);
  return result.changes;
}

export type ReadingListStats = {
  total: number;
  unread: number;
  read: number;
  skipped: number;
  expired: number;
  today: { added: number; consumed: number };
  week: { added: number; consumed: number };
};

export function getReadingListStats(): ReadingListStats {
  const db = getDb();
  const totals = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'queued'   THEN 1 ELSE 0 END) AS unread,
         SUM(CASE WHEN status = 'read'     THEN 1 ELSE 0 END) AS read,
         SUM(CASE WHEN status = 'skipped'  THEN 1 ELSE 0 END) AS skipped,
         SUM(CASE WHEN status = 'expired'  THEN 1 ELSE 0 END) AS expired
       FROM agent_reading_list arl
       WHERE EXISTS (
         SELECT 1 FROM agents a WHERE a.slug = arl.agent_slug
           AND a.active = 1 AND a.feeds_enabled = 1
       )`,
    )
    .get() as {
      total: number;
      unread: number;
      read: number;
      skipped: number;
      expired: number;
    };

  const windowRow = (since: string) =>
    db
      .prepare(
        `SELECT
           SUM(CASE WHEN added_at     >= datetime('now', ?) THEN 1 ELSE 0 END) AS added,
           SUM(CASE WHEN processed_at >= datetime('now', ?) AND status = 'read' THEN 1 ELSE 0 END) AS consumed
         FROM agent_reading_list arl
         WHERE EXISTS (
           SELECT 1 FROM agents a WHERE a.slug = arl.agent_slug
             AND a.active = 1 AND a.feeds_enabled = 1
         )`,
      )
      .get(since, since) as { added: number | null; consumed: number | null };

  const today = windowRow("-1 day");
  const week = windowRow("-7 days");

  return {
    total: totals.total ?? 0,
    unread: totals.unread ?? 0,
    read: totals.read ?? 0,
    skipped: totals.skipped ?? 0,
    expired: totals.expired ?? 0,
    today: { added: today.added ?? 0, consumed: today.consumed ?? 0 },
    week: { added: week.added ?? 0, consumed: week.consumed ?? 0 },
  };
}

// ─── Cross-agent dashboard stats ───
//
// One aggregation per period, scoped to active feeds_enabled agents and the
// feeds they're subscribed to. Cheap enough (≤ 1k items, ≤ 50 reads/min) to
// compute on demand; no precomputation table.

export type FeedsStatsPeriod = {
  added: number;
  consumed: number;
  skim: number;
  read: number;
  deep: number;
};

export type FeedsStatsActivity = {
  type: "consumed";
  title: string | null;
  source: string | null;
  url: string;
  interest_score: number | null;
  surprise_score: number | null;
  brief: string | null;
  summary: string | null;
  agent_slug: string;
  agent_name: string | null;
  agent_emoji: string | null;
  read_mode: "skim" | "read" | "deep";
  read_at: string;
};

export type FeedsStats = {
  generated_at: string;
  last_read_at: string | null;
  entries: {
    total: number;
    unread: number;
    today: FeedsStatsPeriod;
    week: FeedsStatsPeriod;
    alltime: FeedsStatsPeriod;
  };
  feeds: {
    total: number;
    healthy: number;
    erroring: number;
    empty: number;
  };
  reading_list: {
    total: number;
    unread: number;
    read: number;
    skipped: number;
    today: { added: number; consumed: number };
    week: { added: number; consumed: number };
  };
  health: {
    no_content: { today: number; week: number; total: number };
    thin_content: { today: number; week: number; total: number };
    dead_feeds: Array<{
      feed_id: number;
      title: string | null;
      url: string;
      last_status: "ok" | "error" | "empty" | null;
      last_error: string | null;
    }>;
  };
  recent_activity: FeedsStatsActivity[];
};

export function getFeedsStats(opts?: { activityLimit?: number }): FeedsStats {
  const db = getDb();
  const activityLimit = Math.min(Math.max(opts?.activityLimit ?? 60, 1), 200);

  const periodFor = (sinceArg: string | null): FeedsStatsPeriod => {
    const where = sinceArg ? `WHERE ar.read_at >= datetime('now', ?)` : "";
    const args = sinceArg ? [sinceArg] : [];
    const reads = db
      .prepare(
        `SELECT read_mode, COUNT(*) AS n
           FROM agent_reads ar
           ${where}
          GROUP BY read_mode`,
      )
      .all(...args) as Array<{ read_mode: "skim" | "read" | "deep"; n: number }>;
    const period: FeedsStatsPeriod = { added: 0, consumed: 0, skim: 0, read: 0, deep: 0 };
    for (const r of reads) {
      period[r.read_mode] = r.n;
      period.consumed += r.n;
    }
    // "Added" = feed_items.fetched_at within window, on feeds at least one
    // active feeds_enabled agent is subscribed to.
    const addedWhere = sinceArg ? `AND fi.fetched_at >= datetime('now', ?)` : "";
    const added = db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM feed_items fi
          WHERE EXISTS (
            SELECT 1 FROM agent_feeds af
              JOIN agents a ON a.slug = af.agent_slug
             WHERE af.feed_id = fi.feed_id AND af.enabled = 1
               AND a.active = 1 AND a.feeds_enabled = 1
          )
          ${addedWhere}`,
      )
      .get(...args) as { n: number };
    period.added = added.n;
    return period;
  };

  const totalsRow = db
    .prepare(
      // COALESCE the SUM so empty agent_feeds / empty feed_items return 0,
      // not NULL — otherwise the dashboard widget crashes with
      // "Cannot read properties of null (reading 'toLocaleString')".
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN NOT EXISTS (
                SELECT 1 FROM agent_reads ar
                 WHERE ar.feed_item_id = fi.id
              ) THEN 1 ELSE 0 END), 0) AS unread
         FROM feed_items fi
        WHERE EXISTS (
          SELECT 1 FROM agent_feeds af
            JOIN agents a ON a.slug = af.agent_slug
           WHERE af.feed_id = fi.feed_id AND af.enabled = 1
             AND a.active = 1 AND a.feeds_enabled = 1
        )`,
    )
    .get() as { total: number; unread: number };

  const feedsRow = db
    .prepare(
      `SELECT COUNT(DISTINCT f.id) AS total,
              COUNT(DISTINCT CASE WHEN f.last_status = 'ok' THEN f.id END) AS healthy,
              COUNT(DISTINCT CASE WHEN f.last_status = 'error' THEN f.id END) AS erroring,
              COUNT(DISTINCT CASE WHEN f.last_status = 'empty' THEN f.id END) AS empty
         FROM feeds f
         JOIN agent_feeds af ON af.feed_id = f.id AND af.enabled = 1
         JOIN agents a ON a.slug = af.agent_slug
        WHERE a.active = 1 AND a.feeds_enabled = 1`,
    )
    .get() as { total: number; healthy: number; erroring: number; empty: number };

  const healthCountFor = (col: "no_content" | "thin"): { today: number; week: number; total: number } => {
    const predicate =
      col === "no_content" ? `fi.content_text IS NULL` : `fi.content_quality = 'thin'`;
    const base = `FROM feed_items fi
                  WHERE ${predicate}
                    AND EXISTS (
                      SELECT 1 FROM agent_feeds af
                        JOIN agents a ON a.slug = af.agent_slug
                       WHERE af.feed_id = fi.feed_id AND af.enabled = 1
                         AND a.active = 1 AND a.feeds_enabled = 1
                    )`;
    const today = db
      .prepare(`SELECT COUNT(*) AS n ${base} AND fi.fetched_at >= datetime('now', '-1 day')`)
      .get() as { n: number };
    const week = db
      .prepare(`SELECT COUNT(*) AS n ${base} AND fi.fetched_at >= datetime('now', '-7 days')`)
      .get() as { n: number };
    const total = db.prepare(`SELECT COUNT(*) AS n ${base}`).get() as { n: number };
    return { today: today.n, week: week.n, total: total.n };
  };

  const deadFeeds = db
    .prepare(
      `SELECT f.id AS feed_id, f.title, f.url, f.last_status, f.last_error
         FROM feeds f
         JOIN agent_feeds af ON af.feed_id = f.id AND af.enabled = 1
         JOIN agents a ON a.slug = af.agent_slug AND a.active = 1 AND a.feeds_enabled = 1
        WHERE f.last_status = 'error'
        GROUP BY f.id
        ORDER BY f.last_fetched_at DESC
        LIMIT 5`,
    )
    .all() as FeedsStats["health"]["dead_feeds"];

  const recent = db
    .prepare(
      `SELECT 'consumed' AS type,
              fi.title, f.title AS source, fi.url,
              ar.interest_score, ar.surprise_score, ar.brief, fi.summary,
              ar.agent_slug, a.name AS agent_name, a.emoji AS agent_emoji,
              ar.read_mode, ar.read_at
         FROM agent_reads ar
         JOIN feed_items fi ON fi.id = ar.feed_item_id
         JOIN feeds f ON f.id = fi.feed_id
         JOIN agents a ON a.slug = ar.agent_slug
        WHERE a.active = 1 AND a.feeds_enabled = 1
        ORDER BY ar.read_at DESC
        LIMIT ?`,
    )
    .all(activityLimit) as FeedsStatsActivity[];

  const lastReadRow = db
    .prepare(`SELECT MAX(read_at) AS m FROM agent_reads`)
    .get() as { m: string | null };

  return {
    generated_at: new Date().toISOString(),
    last_read_at: lastReadRow.m,
    entries: {
      total: totalsRow.total,
      unread: totalsRow.unread,
      today: periodFor("-1 day"),
      week: periodFor("-7 days"),
      alltime: periodFor(null),
    },
    feeds: feedsRow,
    reading_list: getReadingListStats(),
    health: {
      no_content: healthCountFor("no_content"),
      thin_content: healthCountFor("thin"),
      dead_feeds: deadFeeds,
    },
    recent_activity: recent,
  };
}

// ─── Reading history (per-agent search + stats) ───

export type AgentReadRow = {
  id: number;
  agent_slug: string;
  feed_item_id: number;
  read_mode: "skim" | "read" | "deep";
  interest_score: number | null;
  surprise_score: number | null;
  brief: string | null;
  read_at: string;
  item_title: string | null;
  item_url: string;
  item_summary: string | null;
  item_published_at: string | null;
  feed_id: number;
  feed_title: string | null;
  feed_url: string;
};

export type AgentReadNotes = {
  summary: string | null;
  take: string | null;
  highlights: string[];
};

/** Fetch notes for a set of feed items in one query, grouped by item ID. */
export function getAgentReadNotes(
  agentSlug: string,
  feedItemIds: number[],
): Map<number, AgentReadNotes> {
  const itemIds = [...new Set(feedItemIds)];
  if (itemIds.length === 0) return new Map();

  const rows = getDb()
    .prepare(
      `SELECT feed_item_id, type, content
         FROM agent_notes
        WHERE agent_slug = ?
          AND feed_item_id IN (${itemIds.map(() => "?").join(", ")})
          AND type IN ('summary', 'highlight', 'take')
        ORDER BY created_at DESC, id DESC`,
    )
    .all(agentSlug, ...itemIds) as Array<{
      feed_item_id: number;
      type: "summary" | "highlight" | "take";
      content: string;
    }>;

  const notesByItem = new Map<number, AgentReadNotes>();
  for (const row of rows) {
    let notes = notesByItem.get(row.feed_item_id);
    if (!notes) {
      notes = { summary: null, take: null, highlights: [] };
      notesByItem.set(row.feed_item_id, notes);
    }
    if (row.type === "highlight") notes.highlights.push(row.content);
    else if (notes[row.type] === null) notes[row.type] = row.content;
  }
  return notesByItem;
}

export function searchAgentReads(args: {
  agentSlug: string;
  query?: string;
  source?: string;
  depth?: "skim" | "read" | "deep";
  minInterest?: number;
  sinceDays?: number;
  /** Exclude reads newer than N days ago — pairs with sinceDays to select a past window (e.g. sinceDays=14, untilDays=7 for "the week before last"). */
  untilDays?: number;
  limit?: number;
}): AgentReadRow[] {
  const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
  const sinceDays = Math.min(Math.max(args.sinceDays ?? 30, 1), 365);
  const conditions = ["ar.agent_slug = ?", "ar.read_at >= datetime('now', ?)"];
  const vals: unknown[] = [args.agentSlug, `-${sinceDays} days`];
  if (args.untilDays !== undefined) {
    const untilDays = Math.min(Math.max(args.untilDays, 0), sinceDays);
    conditions.push("ar.read_at < datetime('now', ?)");
    vals.push(`-${untilDays} days`);
  }

  const q = args.query?.trim();
  if (q) {
    const ftsQuery = sanitizeFtsQuery(q);
    const like = `%${q}%`;
    if (ftsQuery) {
      conditions.push(`(
        fi.id IN (SELECT rowid FROM feed_items_fts WHERE feed_items_fts MATCH ?) OR
        fi.id IN (SELECT an.feed_item_id
                    FROM agent_notes_fts
                    JOIN agent_notes an ON an.id = agent_notes_fts.rowid
                   WHERE agent_notes_fts MATCH ? AND an.agent_slug = ?) OR
        ar.brief LIKE ?
      )`);
      vals.push(ftsQuery, ftsQuery, args.agentSlug, like);
    } else {
      conditions.push("(fi.title LIKE ? OR fi.summary LIKE ? OR ar.brief LIKE ?)");
      vals.push(like, like, like);
    }
  }
  const src = args.source?.trim();
  if (src) {
    conditions.push("(f.title LIKE ? OR f.url LIKE ?)");
    const like = `%${src}%`;
    vals.push(like, like);
  }
  if (args.depth) {
    conditions.push("ar.read_mode = ?");
    vals.push(args.depth);
  }
  if (args.minInterest !== undefined) {
    conditions.push("ar.interest_score >= ?");
    vals.push(args.minInterest);
  }
  vals.push(limit);

  return getDb()
    .prepare(
      `SELECT ar.id, ar.agent_slug, ar.feed_item_id, ar.read_mode,
              ar.interest_score, ar.surprise_score, ar.brief, ar.read_at,
              fi.title AS item_title, fi.url AS item_url,
              fi.summary AS item_summary, fi.published_at AS item_published_at,
              f.id AS feed_id, f.title AS feed_title, f.url AS feed_url
         FROM agent_reads ar
         JOIN feed_items fi ON fi.id = ar.feed_item_id
         JOIN feeds f ON f.id = fi.feed_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY ar.read_at DESC
        LIMIT ?`,
    )
    .all(...vals) as AgentReadRow[];
}

export type AgentReadsStats = {
  agentSlug: string;
  sinceDays: number;
  totalReads: number;
  uniqueItems: number;
  byDepth: { skim: number; read: number; deep: number };
  bySource: Array<{
    feed_id: number;
    feed_title: string | null;
    feed_url: string;
    reads: number;
    deep_reads: number;
    unique_items: number;
  }>;
  topItems: Array<{
    feed_item_id: number;
    title: string | null;
    url: string;
    feed_title: string | null;
    max_interest_score: number | null;
    max_surprise_score: number | null;
    max_depth: "skim" | "read" | "deep" | null;
    last_read_at: string;
    latest_brief: string | null;
  }>;
};

export function agentReadsStats(args: {
  agentSlug: string;
  sinceDays?: number;
  topLimit?: number;
}): AgentReadsStats {
  const db = getDb();
  const sinceDays = Math.min(Math.max(args.sinceDays ?? 7, 1), 365);
  const topLimit = Math.min(Math.max(args.topLimit ?? 10, 1), 50);
  const sinceArg = `-${sinceDays} days`;

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS total, COUNT(DISTINCT feed_item_id) AS unique_items
         FROM agent_reads
        WHERE agent_slug = ? AND read_at >= datetime('now', ?)`,
    )
    .get(args.agentSlug, sinceArg) as { total: number; unique_items: number };

  const depthRows = db
    .prepare(
      `SELECT read_mode, COUNT(*) AS n
         FROM agent_reads
        WHERE agent_slug = ? AND read_at >= datetime('now', ?)
        GROUP BY read_mode`,
    )
    .all(args.agentSlug, sinceArg) as Array<{
      read_mode: "skim" | "read" | "deep";
      n: number;
    }>;
  const byDepth = { skim: 0, read: 0, deep: 0 };
  for (const r of depthRows) byDepth[r.read_mode] = r.n;

  const bySource = db
    .prepare(
      `SELECT f.id AS feed_id, f.title AS feed_title, f.url AS feed_url,
              COUNT(*) AS reads,
              SUM(CASE WHEN ar.read_mode = 'deep' THEN 1 ELSE 0 END) AS deep_reads,
              COUNT(DISTINCT ar.feed_item_id) AS unique_items
         FROM agent_reads ar
         JOIN feed_items fi ON fi.id = ar.feed_item_id
         JOIN feeds f ON f.id = fi.feed_id
        WHERE ar.agent_slug = ? AND ar.read_at >= datetime('now', ?)
        GROUP BY f.id
        ORDER BY reads DESC, deep_reads DESC`,
    )
    .all(args.agentSlug, sinceArg) as AgentReadsStats["bySource"];

  const topItems = db
    .prepare(
      `SELECT fi.id AS feed_item_id, fi.title, fi.url,
              f.title AS feed_title,
              MAX(ar.interest_score) AS max_interest_score,
              MAX(ar.surprise_score) AS max_surprise_score,
              CASE
                WHEN MAX(CASE WHEN ar.read_mode = 'deep' THEN 1 ELSE 0 END) = 1 THEN 'deep'
                WHEN MAX(CASE WHEN ar.read_mode = 'read' THEN 1 ELSE 0 END) = 1 THEN 'read'
                WHEN MAX(CASE WHEN ar.read_mode = 'skim' THEN 1 ELSE 0 END) = 1 THEN 'skim'
                ELSE NULL
              END AS max_depth,
              MAX(ar.read_at) AS last_read_at,
              (SELECT brief FROM agent_reads ar2
                 WHERE ar2.agent_slug = ar.agent_slug
                   AND ar2.feed_item_id = ar.feed_item_id
                   AND ar2.brief IS NOT NULL
                 ORDER BY CASE ar2.read_mode WHEN 'deep' THEN 3 WHEN 'read' THEN 2 WHEN 'skim' THEN 1 ELSE 0 END DESC,
                          ar2.read_at DESC
                 LIMIT 1) AS latest_brief
         FROM agent_reads ar
         JOIN feed_items fi ON fi.id = ar.feed_item_id
         JOIN feeds f ON f.id = fi.feed_id
        WHERE ar.agent_slug = ? AND ar.read_at >= datetime('now', ?)
        GROUP BY fi.id
        ORDER BY max_interest_score IS NULL, max_interest_score DESC, last_read_at DESC
        LIMIT ?`,
    )
    .all(args.agentSlug, sinceArg, topLimit) as AgentReadsStats["topItems"];

  return {
    agentSlug: args.agentSlug,
    sinceDays,
    totalReads: totals.total,
    uniqueItems: totals.unique_items,
    byDepth,
    bySource,
    topItems,
  };
}
