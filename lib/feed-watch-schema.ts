/**
 * Schema for video watching in the feeds pipeline.
 *
 *   agent_feeds.watch_mode       per-subscription: never | auto | always
 *   feed_items.content_failures  consecutive body/transcript fetch failures
 *   feed_items.content_error     last fetch failure message
 *   feed_items.media_duration_seconds  video length when the reader exposed it
 *   agent_watches                one row per watch attempt, reservation, or skip;
 *                                origin = 'feed' (cron pass) or 'chat' (read_url)
 *
 * Kept out of lib/db.ts so tests can apply it to an in-memory database.
 */
import type Database from "better-sqlite3";

export const WATCH_MODES = ["never", "auto", "always"] as const;
export type WatchMode = (typeof WATCH_MODES)[number];
export const DEFAULT_WATCH_MODE: WatchMode = "never";

export function isWatchMode(value: unknown): value is WatchMode {
  return typeof value === "string" && (WATCH_MODES as readonly string[]).includes(value);
}

export function assertWatchMode(value: unknown): asserts value is WatchMode {
  if (!isWatchMode(value)) {
    throw new Error("watch_mode must be 'never', 'auto', or 'always'");
  }
}

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

/**
 * agent_watches.status: ok / failed (a watch ran), skipped (classifier said no),
 * pending (a watch in flight, reserved before the paid call), blocked (not
 * attempted: hourly cap or no video model configured).
 */
export const WATCH_STATUSES = ["ok", "failed", "skipped", "pending", "blocked"] as const;

const AGENT_WATCHES_COLUMNS = `
      id INTEGER PRIMARY KEY,
      agent_slug TEXT NOT NULL REFERENCES agents(slug) ON DELETE CASCADE,
      feed_item_id INTEGER REFERENCES feed_items(id) ON DELETE SET NULL,
      url TEXT NOT NULL,
      video_id TEXT NOT NULL,
      model TEXT,
      processing TEXT CHECK (processing IN ('agentic', 'static')),
      description TEXT,
      impressions TEXT,
      interest_score REAL,
      prompt_tokens INTEGER,
      tool_use_tokens INTEGER,
      thought_tokens INTEGER,
      output_tokens INTEGER,
      duration_ms INTEGER,
      status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped', 'pending', 'blocked')),
      error TEXT,
      classifier_reason TEXT,
      origin TEXT NOT NULL DEFAULT 'feed' CHECK (origin IN ('feed', 'chat')),
      watched_at TEXT NOT NULL DEFAULT (datetime('now'))
`;

const AGENT_WATCHES_INDEXES = `
    CREATE INDEX IF NOT EXISTS idx_agent_watches_agent_video
      ON agent_watches(agent_slug, video_id, watched_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_watches_agent_item
      ON agent_watches(agent_slug, feed_item_id);
    CREATE INDEX IF NOT EXISTS idx_agent_watches_agent_time
      ON agent_watches(agent_slug, watched_at DESC);
`;

export function ensureFeedWatchSchema(db: Database.Database): void {
  const afCols = columnNames(db, "agent_feeds");
  if (afCols.length > 0 && !afCols.includes("watch_mode")) {
    db.exec(
      "ALTER TABLE agent_feeds ADD COLUMN watch_mode TEXT NOT NULL DEFAULT 'never' CHECK (watch_mode IN ('never', 'auto', 'always'))",
    );
  }

  const fiCols = columnNames(db, "feed_items");
  if (fiCols.length > 0 && !fiCols.includes("content_failures")) {
    db.exec("ALTER TABLE feed_items ADD COLUMN content_failures INTEGER NOT NULL DEFAULT 0");
  }
  if (fiCols.length > 0 && !fiCols.includes("content_error")) {
    db.exec("ALTER TABLE feed_items ADD COLUMN content_error TEXT");
  }
  if (fiCols.length > 0 && !fiCols.includes("media_duration_seconds")) {
    db.exec("ALTER TABLE feed_items ADD COLUMN media_duration_seconds REAL");
  }

  db.exec(`CREATE TABLE IF NOT EXISTS agent_watches (${AGENT_WATCHES_COLUMNS});`);
  const tableSql =
    (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_watches'").get() as
      | { sql: string }
      | undefined)?.sql ?? "";
  if (!tableSql.includes("'blocked'")) rebuildAgentWatches(db);
  db.exec(AGENT_WATCHES_INDEXES);
}

/** Copy agent_watches into the current shape; SQLite can't widen a CHECK in place. */
function rebuildAgentWatches(db: Database.Database): void {
  const keep = columnNames(db, "agent_watches");
  db.transaction(() => {
    db.exec(`CREATE TABLE agent_watches_new (${AGENT_WATCHES_COLUMNS});`);
    const cols = columnNames(db, "agent_watches_new").filter((c) => keep.includes(c)).join(", ");
    db.exec(`INSERT INTO agent_watches_new (${cols}) SELECT ${cols} FROM agent_watches;`);
    db.exec("DROP TABLE agent_watches; ALTER TABLE agent_watches_new RENAME TO agent_watches;");
  })();
}

