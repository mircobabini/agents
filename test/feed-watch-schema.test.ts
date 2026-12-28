import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import type * as SchemaModule from "../lib/feed-watch-schema";
const { ensureFeedWatchSchema, isWatchMode }: typeof SchemaModule = await import("../lib/feed-watch-schema" + ".ts");
import type * as CandidatesModule from "../plugins/feeds/lib/watch-candidates";
const { CHAT_WATCH_TIMEOUT_MS, READ_FAILURE_LIMIT, WATCH_MAX_ATTEMPTS, countRecentChatWatches, expireStalePendingWatches, isYouTubeVideoUrl, reserveChatWatch, selectWatchCandidates }: typeof CandidatesModule = await import("../plugins/feeds/lib/watch-candidates" + ".ts");

// Pre-watch shapes of the feed tables, as an existing install has them.
function legacyDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE agents (slug TEXT PRIMARY KEY);
    CREATE TABLE feeds (id INTEGER PRIMARY KEY, url TEXT NOT NULL, title TEXT);
    CREATE TABLE feed_items (
      id INTEGER PRIMARY KEY, feed_id INTEGER NOT NULL, guid TEXT NOT NULL, url TEXT NOT NULL,
      title TEXT, author TEXT, published_at TEXT, summary TEXT, content_text TEXT
    );
    CREATE TABLE agent_feeds (
      agent_slug TEXT NOT NULL, feed_id INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 5,
      favorite INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL DEFAULT 'read',
      PRIMARY KEY (agent_slug, feed_id)
    );
    CREATE TABLE agent_reads (
      id INTEGER PRIMARY KEY, agent_slug TEXT NOT NULL, feed_item_id INTEGER NOT NULL,
      read_mode TEXT NOT NULL CHECK (read_mode IN ('skim', 'read', 'deep')),
      interest_score REAL, read_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  db.prepare("INSERT INTO agents (slug) VALUES ('botley')").run();
  return db;
}

test("migration: watch_mode defaults to never on existing subscriptions, CHECK enforced, idempotent", () => {
  const db = legacyDb();
  db.prepare("INSERT INTO feeds (id, url, title) VALUES (1, 'https://example.com/feed', 'Acme')").run();
  db.prepare("INSERT INTO agent_feeds (agent_slug, feed_id) VALUES ('botley', 1)").run();
  db.prepare("INSERT INTO feed_items (id, feed_id, guid, url) VALUES (1, 1, 'g', 'https://example.com/a')").run();

  ensureFeedWatchSchema(db);
  ensureFeedWatchSchema(db);

  const sub = db.prepare("SELECT watch_mode FROM agent_feeds").get() as { watch_mode: string };
  assert.equal(sub.watch_mode, "never");
  db.prepare("INSERT INTO feeds (id, url, title) VALUES (2, 'https://example.com/feed2', 'New')").run();
  db.prepare("INSERT INTO agent_feeds (agent_slug, feed_id) VALUES ('botley', 2)").run();
  const fresh = db.prepare("SELECT watch_mode FROM agent_feeds WHERE feed_id = 2").get() as { watch_mode: string };
  assert.equal(fresh.watch_mode, "never");
  const item = db
    .prepare("SELECT content_failures, content_error, media_duration_seconds FROM feed_items")
    .get() as Record<string, unknown>;
  assert.deepEqual(item, { content_failures: 0, content_error: null, media_duration_seconds: null });

  assert.throws(() => db.prepare("UPDATE agent_feeds SET watch_mode = 'sometimes'").run(), /CHECK/);
  db.prepare("UPDATE agent_feeds SET watch_mode = 'auto'").run();

  const cols = (db.prepare("PRAGMA table_info(agent_watches)").all() as Array<{ name: string }>).map((c) => c.name);
  for (const col of [
    "agent_slug", "feed_item_id", "url", "video_id", "model", "processing", "description",
    "impressions", "interest_score", "prompt_tokens", "tool_use_tokens", "thought_tokens",
    "output_tokens", "duration_ms", "status", "error", "classifier_reason", "origin", "watched_at",
  ]) {
    assert.ok(cols.includes(col), `agent_watches.${col}`);
  }
  assert.throws(
    () =>
      db.prepare(
        "INSERT INTO agent_watches (agent_slug, url, video_id, status) VALUES ('botley', 'u', 'v', 'maybe')",
      ).run(),
    /CHECK/,
  );
  assert.throws(
    () =>
      db.prepare(
        "INSERT INTO agent_watches (agent_slug, url, video_id, status, processing) VALUES ('botley', 'u', 'v', 'ok', 'AGENTIC')",
      ).run(),
    /CHECK/,
  );
});

test("isWatchMode / isYouTubeVideoUrl", () => {
  assert.ok(isWatchMode("never") && isWatchMode("auto") && isWatchMode("always"));
  assert.ok(!isWatchMode("sometimes") && !isWatchMode(undefined));
  assert.ok(isYouTubeVideoUrl("https://www.youtube.com/watch?v=AAAAAAAAAAA"));
  assert.ok(isYouTubeVideoUrl("https://youtu.be/AAAAAAAAAAA"));
  assert.ok(isYouTubeVideoUrl("https://m.youtube.com/watch?v=AAAAAAAAAAA"));
  assert.ok(!isYouTubeVideoUrl("https://www.youtube.com/@acme"));
  assert.ok(!isYouTubeVideoUrl("https://example.com/watch?v=AAAAAAAAAAA"));
  assert.ok(!isYouTubeVideoUrl("https://notyoutube.com/watch?v=AAAAAAAAAAA"));
});

function seededDb() {
  const db = legacyDb();
  ensureFeedWatchSchema(db);
  const feed = db.prepare("INSERT INTO feeds (id, url, title) VALUES (?, ?, ?)");
  feed.run(1, "https://www.youtube.com/feeds/videos.xml?channel_id=A", "Channel A");
  feed.run(2, "https://www.youtube.com/feeds/videos.xml?channel_id=B", "Channel B");
  feed.run(3, "https://www.youtube.com/feeds/videos.xml?channel_id=C", "Channel C");
  feed.run(4, "https://example.com/feed.xml", "Acme Blog");
  const sub = db.prepare("INSERT INTO agent_feeds (agent_slug, feed_id, watch_mode) VALUES ('botley', ?, ?)");
  sub.run(1, "auto");
  sub.run(2, "never");
  sub.run(3, "always");
  sub.run(4, "auto");

  let n = 0;
  const item = (id: number, feedId: number, opts: { failures?: number; url?: string } = {}) => {
    n++;
    db.prepare(
      `INSERT INTO feed_items (id, feed_id, guid, url, title, published_at, content_failures)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      feedId,
      `g${id}`,
      opts.url ?? `https://www.youtube.com/watch?v=VID${String(id).padStart(8, "0")}`,
      `Item ${id}`,
      `2026-10-${String(n).padStart(2, "0")}T00:00:00Z`,
      opts.failures ?? 0,
    );
  };
  const read = (itemId: number, mode: "skim" | "read" | "deep", interest: number) =>
    db.prepare(
      "INSERT INTO agent_reads (agent_slug, feed_item_id, read_mode, interest_score) VALUES ('botley', ?, ?, ?)",
    ).run(itemId, mode, interest);
  const watch = (itemId: number, status: "ok" | "failed" | "skipped") =>
    db.prepare(
      "INSERT INTO agent_watches (agent_slug, feed_item_id, url, video_id, status) VALUES ('botley', ?, 'u', 'v', ?)",
    ).run(itemId, status);

  item(11, 1); read(11, "skim", 6.5); read(11, "read", 7); // A: read → eligible
  item(12, 1, { failures: 1 }); read(12, "skim", 8); // A: captionless, read failed → eligible
  item(13, 1); read(13, "skim", 8); // A: read pass hasn't run yet → not yet
  item(14, 1, { failures: 1 }); read(14, "skim", 4); // A: below threshold
  item(21, 2); read(21, "read", 9); // B: watch_mode never
  item(31, 3); read(31, "read", 6.5); // C: always, eligible
  item(32, 3); read(32, "read", 7); watch(32, "ok"); // C: already watched
  item(33, 3); read(33, "read", 8); watch(33, "failed"); watch(33, "failed"); // C: out of attempts
  item(34, 3); read(34, "read", 8); watch(34, "failed"); // C: one failure, retry allowed
  item(35, 3); read(35, "read", 9); watch(35, "skipped"); // C: non-classifier skip (e.g. no video id)
  item(41, 4, { url: "https://example.com/post" }); read(41, "read", 9); // not a video
  return db;
}

test("watch candidates: thresholds, read-pass ordering, watch_mode, attempts, video-only", () => {
  const db = seededDb();
  const all = selectWatchCandidates(db, { agentSlug: "botley", limit: 10, perSource: 10, minInterest: 6 });
  assert.deepEqual(
    all.map((c) => c.id),
    [34, 12, 11, 31],
  );
  const captionless = all.find((c) => c.id === 12)!;
  assert.equal(captionless.was_read, 0);
  assert.equal(captionless.content_failures, 1);
  assert.equal(captionless.watch_mode, "auto");
  assert.equal(all.find((c) => c.id === 31)!.watch_mode, "always");
  assert.equal(all.find((c) => c.id === 11)!.best_interest, 7);
});

test("watch candidates: per-source cap and limit", () => {
  const db = seededDb();
  const capped = selectWatchCandidates(db, { agentSlug: "botley", limit: 3, perSource: 1, minInterest: 6 });
  assert.deepEqual(capped.map((c) => c.id), [34, 12]);
  const one = selectWatchCandidates(db, { agentSlug: "botley", limit: 1, perSource: 1, minInterest: 6 });
  assert.deepEqual(one.map((c) => c.id), [34]);
  assert.deepEqual(selectWatchCandidates(db, { agentSlug: "botley", limit: 0, perSource: 1, minInterest: 6 }), []);
  assert.deepEqual(selectWatchCandidates(db, { agentSlug: "nobody", limit: 5, perSource: 1, minInterest: 6 }), []);
});

test("watch candidates: only feed-pass failures count toward the attempt limit", () => {
  const db = seededDb();
  const fail = db.prepare(
    "INSERT INTO agent_watches (agent_slug, feed_item_id, url, video_id, status, origin) VALUES ('botley', 11, 'u', 'v', 'failed', ?)",
  );
  fail.run("chat");
  fail.run("chat");
  fail.run("chat");
  const ids = () => selectWatchCandidates(db, { agentSlug: "botley", limit: 10, perSource: 10, minInterest: 6 }).map((c) => c.id);
  assert.ok(ids().includes(11));
  fail.run("feed");
  fail.run("feed");
  assert.ok(!ids().includes(11));
});

test("watch candidates: a second failure retires the item", () => {
  const db = seededDb();
  db.prepare(
    "INSERT INTO agent_watches (agent_slug, feed_item_id, url, video_id, status) VALUES ('botley', 34, 'u', 'v', 'failed')",
  ).run();
  const ids = selectWatchCandidates(db, { agentSlug: "botley", limit: 10, perSource: 10, minInterest: 6 }).map(
    (c) => c.id,
  );
  assert.ok(!ids.includes(34));
  assert.equal(WATCH_MAX_ATTEMPTS, 2);
  assert.ok(READ_FAILURE_LIMIT >= 2);
});

test("migration: agent_watches.origin is added to a pre-origin table and defaults to feed", () => {
  const db = legacyDb();
  db.exec(`CREATE TABLE agent_watches (
    id INTEGER PRIMARY KEY, agent_slug TEXT NOT NULL, feed_item_id INTEGER, url TEXT NOT NULL,
    video_id TEXT NOT NULL, status TEXT NOT NULL, watched_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.prepare("INSERT INTO agent_watches (agent_slug, url, video_id, status) VALUES ('botley', 'u', 'v', 'ok')").run();
  ensureFeedWatchSchema(db);
  ensureFeedWatchSchema(db);
  assert.equal((db.prepare("SELECT origin FROM agent_watches").get() as { origin: string }).origin, "feed");
  assert.throws(() => db.prepare("UPDATE agent_watches SET origin = 'api'").run(), /CHECK/);
});

test("countRecentChatWatches: counts chat attempts in the last hour, not feed watches, skips, or old rows", () => {
  const db = legacyDb();
  ensureFeedWatchSchema(db);
  db.prepare("INSERT INTO agents (slug) VALUES ('other')").run();
  const add = db.prepare(
    "INSERT INTO agent_watches (agent_slug, url, video_id, status, origin, watched_at) VALUES (?, 'u', 'v', ?, ?, datetime('now', ?))",
  );
  add.run("botley", "ok", "chat", "-5 minutes");
  add.run("botley", "failed", "chat", "-50 minutes");
  add.run("botley", "skipped", "chat", "-1 minutes");
  add.run("botley", "ok", "feed", "-1 minutes");
  add.run("botley", "ok", "chat", "-2 hours");
  add.run("other", "ok", "chat", "-1 minutes");
  assert.equal(countRecentChatWatches(db, "botley"), 2);
  assert.equal(countRecentChatWatches(db, "other"), 1);
  assert.equal(countRecentChatWatches(db, "nobody"), 0);
});

test("watch candidates: 'always' ignores classifier skips; pending and other skips still exclude", () => {
  const db = seededDb();
  const row = db.prepare(
    "INSERT INTO agent_watches (agent_slug, feed_item_id, url, video_id, status, classifier_reason) VALUES ('botley', ?, 'u', 'v', ?, ?)",
  );
  const item = db.prepare(
    "INSERT INTO feed_items (id, feed_id, guid, url, title) VALUES (?, ?, ?, ?, 'x')",
  );
  const read = db.prepare(
    "INSERT INTO agent_reads (agent_slug, feed_item_id, read_mode, interest_score) VALUES ('botley', ?, 'read', 9)",
  );
  for (const [id, feedId] of [[36, 3], [37, 3], [15, 1]]) {
    item.run(id, feedId, `g${id}`, `https://www.youtube.com/watch?v=VID${String(id).padStart(8, "0")}`);
    read.run(id);
  }
  row.run(36, "skipped", "talking heads"); // always + classifier no → eligible again
  row.run(37, "pending", null); // in flight → excluded
  row.run(15, "skipped", "talking heads"); // auto + classifier no → excluded
  const ids = selectWatchCandidates(db, { agentSlug: "botley", limit: 20, perSource: 20, minInterest: 6 }).map((c) => c.id);
  assert.ok(ids.includes(36));
  assert.ok(!ids.includes(37));
  assert.ok(!ids.includes(15));
  assert.ok(!ids.includes(35));
});

test("migration: a pre-pending agent_watches table is rebuilt with pending/blocked statuses, keeping rows", () => {
  const db = legacyDb();
  db.exec(`CREATE TABLE agent_watches (
    id INTEGER PRIMARY KEY, agent_slug TEXT NOT NULL, feed_item_id INTEGER, url TEXT NOT NULL,
    video_id TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped')),
    classifier_reason TEXT, watched_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.prepare("INSERT INTO agent_watches (id, agent_slug, url, video_id, status, classifier_reason) VALUES (7, 'botley', 'u', 'v', 'skipped', 'r')").run();
  ensureFeedWatchSchema(db);
  ensureFeedWatchSchema(db);
  const kept = db.prepare("SELECT id, status, classifier_reason, origin FROM agent_watches").all();
  assert.deepEqual(kept, [{ id: 7, status: "skipped", classifier_reason: "r", origin: "feed" }]);
  for (const status of ["pending", "blocked"]) {
    db.prepare("INSERT INTO agent_watches (agent_slug, url, video_id, status) VALUES ('botley', 'u', 'v', ?)").run(status);
  }
  assert.throws(() => db.prepare("INSERT INTO agent_watches (agent_slug, url, video_id, status) VALUES ('botley', 'u', 'v', 'maybe')").run(), /CHECK/);
  const indexes = (db.prepare("PRAGMA index_list(agent_watches)").all() as Array<{ name: string }>).map((i) => i.name);
  assert.ok(indexes.includes("idx_agent_watches_agent_video"));
});

test("reserveChatWatch: one pending row per video, pending counts toward the cap", () => {
  const db = legacyDb();
  ensureFeedWatchSchema(db);
  const args = { agentSlug: "botley", url: "u", feedItemId: null, cap: 2 };
  const first = reserveChatWatch(db, { ...args, videoId: "AAAAAAAAAAA" });
  assert.equal(first.ok, true);
  const dup = reserveChatWatch(db, { ...args, videoId: "AAAAAAAAAAA" });
  assert.deepEqual(dup.ok ? null : dup.kind, "in_progress");
  assert.equal(reserveChatWatch(db, { ...args, videoId: "BBBBBBBBBBB" }).ok, true);
  assert.equal(countRecentChatWatches(db, "botley"), 2);
  const capped = reserveChatWatch(db, { ...args, videoId: "CCCCCCCCCCC" });
  assert.equal(capped.ok ? null : capped.kind, "capped");
  db.prepare("UPDATE agent_watches SET status = 'ok' WHERE video_id = 'AAAAAAAAAAA'").run();
  const again = reserveChatWatch(db, { ...args, cap: 10, videoId: "AAAAAAAAAAA" });
  assert.equal(again.ok ? null : again.kind, "watched");
  // Blocked rows record refusals; they neither count nor block.
  db.prepare("INSERT INTO agent_watches (agent_slug, url, video_id, status, origin) VALUES ('botley', 'u', 'DDDDDDDDDDD', 'blocked', 'chat')").run();
  assert.equal(countRecentChatWatches(db, "botley"), 2);
  assert.equal(reserveChatWatch(db, { ...args, cap: 10, videoId: "DDDDDDDDDDD" }).ok, true);
});

test("expireStalePendingWatches: stale chat reservations stop blocking; fresh ones and feed ones within the window stay", () => {
  const db = legacyDb();
  ensureFeedWatchSchema(db);
  const add = db.prepare(
    "INSERT INTO agent_watches (agent_slug, url, video_id, status, origin, watched_at) VALUES ('botley', 'u', ?, 'pending', ?, datetime('now', ?))",
  );
  const staleChat = `-${CHAT_WATCH_TIMEOUT_MS / 1000 + 30} seconds`;
  add.run("STALECHAT00", "chat", staleChat);
  add.run("FRESHCHAT00", "chat", "-10 seconds");
  add.run("FEEDWATCH00", "feed", staleChat);
  add.run("STALEFEED00", "feed", "-2 hours");
  assert.equal(expireStalePendingWatches(db), 2);
  const status = (v: string) => (db.prepare("SELECT status FROM agent_watches WHERE video_id = ?").get(v) as { status: string }).status;
  assert.equal(status("STALECHAT00"), "failed");
  assert.equal(status("FRESHCHAT00"), "pending");
  assert.equal(status("FEEDWATCH00"), "pending");
  assert.equal(status("STALEFEED00"), "failed");
  const args = { agentSlug: "botley", url: "u", feedItemId: null, cap: 10 };
  assert.equal(reserveChatWatch(db, { ...args, videoId: "STALECHAT00" }).ok, true);
  assert.equal(reserveChatWatch(db, { ...args, videoId: "FRESHCHAT00" }).ok, false);
});
