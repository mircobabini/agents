/**
 * Candidate selection for the watch pass, chat watch reservations and the
 * hourly cap, and the read-pass retry guard. Takes the database handle so
 * tests can run it against an in-memory DB.
 */
import type Database from "better-sqlite3";
import type { WatchMode } from "@/lib/feed-watch-schema";

/** Body/transcript fetch failures after which the read pass stops picking an item. */
export const READ_FAILURE_LIMIT = 3;
/** Failed watch attempts per item before the watch pass gives up on it. */
export const WATCH_MAX_ATTEMPTS = 2;
/** Time limit on a chat watch; a chat reservation older than this no longer blocks. */
export const CHAT_WATCH_TIMEOUT_MS = 4 * 60 * 1000;
/** A feed-pass reservation older than this no longer blocks (outlasts the agent lock). */
export const FEED_PENDING_STALE_MS = 30 * 60 * 1000;

export type WatchCandidate = {
  id: number;
  feed_id: number;
  url: string;
  title: string | null;
  author: string | null;
  summary: string | null;
  content_text: string | null;
  content_failures: number;
  media_duration_seconds: number | null;
  published_at: string | null;
  watch_mode: WatchMode;
  feed_title: string | null;
  best_interest: number | null;
  was_read: number;
};

export function isYouTubeVideoUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") return u.pathname.length > 1;
    if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return false;
    return (
      (u.pathname === "/watch" && u.searchParams.has("v")) ||
      u.pathname.startsWith("/shorts/") ||
      u.pathname.startsWith("/embed/")
    );
  } catch {
    return false;
  }
}

/**
 * YouTube items in auto/always subscriptions that the agent rated at or above
 * `minInterest`, whose read pass already ran (read row) or whose transcript
 * fetch failed, and that have no ok/pending watch, no skip (classifier skips
 * are ignored under 'always'), and fewer than WATCH_MAX_ATTEMPTS failed feed-pass
 * watches (chat aborts and expiries don't count). Ordered by interest, capped
 * per source.
 */
export function selectWatchCandidates(
  db: Database.Database,
  args: { agentSlug: string; limit: number; perSource: number; minInterest: number },
): WatchCandidate[] {
  if (args.limit <= 0) return [];
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT fi.id, fi.feed_id, fi.url, fi.title, fi.author, fi.summary, fi.content_text,
                COALESCE(fi.content_failures, 0) AS content_failures,
                fi.media_duration_seconds, fi.published_at,
                af.watch_mode, f.title AS feed_title,
                (SELECT MAX(ar.interest_score) FROM agent_reads ar
                  WHERE ar.agent_slug = af.agent_slug AND ar.feed_item_id = fi.id) AS best_interest,
                EXISTS (SELECT 1 FROM agent_reads ar
                  WHERE ar.agent_slug = af.agent_slug AND ar.feed_item_id = fi.id
                    AND ar.read_mode IN ('read', 'deep')) AS was_read
           FROM feed_items fi
           JOIN agent_feeds af ON af.feed_id = fi.feed_id
           JOIN feeds f ON f.id = fi.feed_id
          WHERE af.agent_slug = ?
            AND af.enabled = 1
            AND af.mode = 'read'
            AND af.watch_mode IN ('auto', 'always')
            AND (fi.url LIKE '%youtube.com/%' OR fi.url LIKE '%youtu.be/%')
            AND NOT EXISTS (
              SELECT 1 FROM agent_watches aw
               WHERE aw.agent_slug = af.agent_slug AND aw.feed_item_id = fi.id
                 AND (aw.status IN ('ok', 'pending')
                      OR (aw.status = 'skipped' AND (af.watch_mode <> 'always' OR aw.classifier_reason IS NULL)))
            )
            AND (
              SELECT COUNT(*) FROM agent_watches aw
               WHERE aw.agent_slug = af.agent_slug AND aw.feed_item_id = fi.id
                 AND aw.status = 'failed' AND aw.origin = 'feed'
            ) < ?
       )
       WHERE best_interest >= ?
         AND (was_read = 1 OR content_failures > 0)
       ORDER BY best_interest DESC, published_at DESC, id DESC
       LIMIT ?`,
    )
    .all(args.agentSlug, WATCH_MAX_ATTEMPTS, args.minInterest, args.limit * 5) as WatchCandidate[];

  const perSource = new Map<number, number>();
  const out: WatchCandidate[] = [];
  for (const row of rows) {
    if (out.length >= args.limit) break;
    if (!isYouTubeVideoUrl(row.url)) continue;
    const count = perSource.get(row.feed_id) || 0;
    if (count >= args.perSource) continue;
    perSource.set(row.feed_id, count + 1);
    out.push(row);
  }
  return out;
}

/** Chat-triggered watch attempts (ok, failed, or in flight) by this agent in the last hour. */
export function countRecentChatWatches(db: Database.Database, agentSlug: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM agent_watches
        WHERE agent_slug = ? AND origin = 'chat' AND status IN ('ok', 'failed', 'pending')
          AND watched_at >= datetime('now', '-1 hour')`,
    )
    .get(agentSlug) as { n: number };
  return row.n;
}

/** Mark reservations past their timeout failed, so a crashed or abandoned watch stops blocking. */
export function expireStalePendingWatches(db: Database.Database): number {
  return db
    .prepare(
      `UPDATE agent_watches
          SET status = 'failed', error = 'Abandoned: no result before the watch timeout'
        WHERE status = 'pending'
          AND watched_at < datetime('now', CASE origin WHEN 'chat' THEN ? ELSE ? END)`,
    )
    .run(`-${Math.round(CHAT_WATCH_TIMEOUT_MS / 1000)} seconds`, `-${Math.round(FEED_PENDING_STALE_MS / 1000)} seconds`)
    .changes;
}

export type ChatWatchReservation =
  | { ok: true; id: number }
  | { ok: false; kind: "in_progress" | "watched" | "capped" };

/**
 * Atomically re-check the hourly cap and in-flight/finished watches of this
 * video, then insert a pending chat row the caller later finishes.
 */
export function reserveChatWatch(
  db: Database.Database,
  args: {
    agentSlug: string;
    videoId: string;
    url: string;
    feedItemId: number | null;
    cap: number;
    classifierReason?: string | null;
  },
): ChatWatchReservation {
  const run = db.transaction((): ChatWatchReservation => {
    expireStalePendingWatches(db);
    const existing = db
      .prepare(
        `SELECT status FROM agent_watches
          WHERE agent_slug = ? AND video_id = ? AND status IN ('ok', 'pending')
          ORDER BY (status = 'ok') DESC LIMIT 1`,
      )
      .get(args.agentSlug, args.videoId) as { status: "ok" | "pending" } | undefined;
    if (existing?.status === "ok") return { ok: false, kind: "watched" };
    if (existing) return { ok: false, kind: "in_progress" };
    if (countRecentChatWatches(db, args.agentSlug) >= args.cap) return { ok: false, kind: "capped" };
    const result = db
      .prepare(
        `INSERT INTO agent_watches (agent_slug, feed_item_id, url, video_id, status, classifier_reason, origin)
         VALUES (?, ?, ?, ?, 'pending', ?, 'chat')`,
      )
      .run(args.agentSlug, args.feedItemId, args.url, args.videoId, args.classifierReason ?? null);
    return { ok: true, id: Number(result.lastInsertRowid) };
  });
  return run.immediate();
}

