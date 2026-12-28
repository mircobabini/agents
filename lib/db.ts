/**
 * SQLite database layer for Stranger Agents.
 *
 * Singleton better-sqlite3 instance. Path set via DATA_DIR env var.
 * Schema covers users, projects, threads, messages, artifacts, and auth tokens.
 */
import { isValidThreadId } from "./thread-id";
import Database from "better-sqlite3";
import { join, resolve } from "node:path";
import { randomInt } from "node:crypto";
import { appConfig } from "@/config/app";
import { boundToolPartsForPersistence } from "@/lib/context-compaction";
import { normalizeItemUrl } from "@/lib/feed-url";
import { ensureFeedWatchSchema } from "@/lib/feed-watch-schema";
import { ensureWorkspaceFileVersionsSchema } from "@/lib/workspace-file-versions";
import { ensureJobsSchema } from "@/lib/jobs/store";
import { ensureSessionsSchema } from "@/lib/sessions/schema";
import { ensureOrchestratorSchema } from "@/lib/orchestrator/schema";
import { ensurePushSchema } from "@/lib/push/schema";
import { ensureWorkspacePublicationsSchema } from "@/lib/publish-dir";
import { messagePreview, isInboxMarker, pickPreview } from "@/lib/inbox-state";
import { publishInboxChange } from "@/lib/inbox-events";
import { bumpTitleGeneration, forgetTitleState } from "@/lib/smart-titles-gen";

// Prefer agents.db; fall back to legacy autobrew.db for un-migrated data dirs
import { existsSync } from "node:fs";
function dbPath(dataDir: string): string {
  const paths = ["agents.db", "autobrew.db"].map((name) => join(dataDir, name));
  return paths.find((path) => existsSync(path)) ?? paths[0];
}

const dbGlobal = globalThis as typeof globalThis & {
  __agentsDb?: { dataDir: string; db: Database.Database | null };
};
const dbState = dbGlobal.__agentsDb ??= { dataDir: "", db: null };

/** Close the shared connection so the next getDb call opens and initializes it again. */
export function closeDb(): void {
  if (dbState.db?.open) dbState.db.close();
  dbState.db = null;
  dbState.dataDir = "";
}

export function resetDb(): void {
  closeDb();
}

export function getDb(): Database.Database {
  const dataDir = resolve(process.env.DATA_DIR || appConfig.paths.dataDir);
  if (dbState.dataDir !== dataDir || !dbState.db?.open) {
    closeDb();
    const db = new Database(dbPath(dataDir));
    dbState.dataDir = dataDir;
    dbState.db = db;
    try {
      db.pragma("journal_mode = WAL");
      db.pragma("foreign_keys = ON");
      db.pragma("busy_timeout = 5000");
      initSchema(db);
    } catch (err) {
      closeDb();
      throw err;
    }
  }
  return dbState.db!;
}

/**
 * An unreleased first build of chat.team_read added `threads.is_private` as NOT NULL DEFAULT 0,
 * which reads every chat as deliberately opened (admins' included). Rebuild it as nullable:
 * keep each 1 (marked private) and turn each 0 into NULL (never chosen), since a 0 there can't be
 * told apart from the default. Fails closed: an admin who opened a chat on that build opens it again.
 * Exported for tests.
 */
export function repairIsPrivateColumn(db: Database.Database) {
  const col = (db.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string; notnull: number }>)
    .find((c) => c.name === "is_private");
  if (!col?.notnull) return;
  db.transaction(() => {
    db.exec("ALTER TABLE threads ADD COLUMN is_private_repair INTEGER");
    db.exec("UPDATE threads SET is_private_repair = CASE WHEN is_private = 1 THEN 1 END");
    db.exec("ALTER TABLE threads DROP COLUMN is_private");
    db.exec("ALTER TABLE threads RENAME COLUMN is_private_repair TO is_private");
  })();
  console.warn("[db] threads.is_private was NOT NULL (unreleased chat.team_read build); rebuilt as nullable, kept private marks");
}

function initSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT,
      role TEXT DEFAULT 'member' CHECK (role IN ('admin', 'member')),
      voice_profile TEXT,
      default_model TEXT DEFAULT 'kimi-k2.5',
      tool_profile TEXT DEFAULT 'chat',
      created_at TEXT DEFAULT (datetime('now')),
      last_login TEXT
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      user_id INTEGER DEFAULT 1,
      name TEXT NOT NULL,
      icon TEXT,
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id);

    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      user_id INTEGER DEFAULT 1,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      title TEXT,
      model TEXT,
      skill_id TEXT,
      voice_id TEXT,
      shared INTEGER DEFAULT 0,
      starred INTEGER DEFAULT 0,
      context_summary TEXT,
      context_summary_version INTEGER DEFAULT 0,
      context_summary_at TEXT,
      context_compaction TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      parts TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      path TEXT NOT NULL DEFAULT 'document.md',
      title TEXT,
      content TEXT,
      content_type TEXT DEFAULT 'markdown',
      render_mode TEXT,
      versions TEXT DEFAULT '[]',
      skill_id TEXT,
      sort_order INTEGER DEFAULT 0,
      is_primary INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(thread_id, path)
    );

    CREATE TABLE IF NOT EXISTS auth_tokens (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_threads_user ON threads(user_id);
    CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id);
    CREATE INDEX IF NOT EXISTS idx_threads_shared ON threads(shared);
    CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id);
    CREATE INDEX IF NOT EXISTS idx_artifacts_thread ON artifacts(thread_id);
    CREATE INDEX IF NOT EXISTS idx_artifacts_path ON artifacts(thread_id, path);
    CREATE INDEX IF NOT EXISTS idx_auth_tokens_email ON auth_tokens(email);

    CREATE TABLE IF NOT EXISTS user_context (
      user_id INTEGER NOT NULL REFERENCES users(id),
      section_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      selected INTEGER DEFAULT 0,
      load_policy TEXT,
      PRIMARY KEY (user_id, section_id, file_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_context_user ON user_context(user_id);

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      scopes TEXT DEFAULT '[]',
      last_used_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);
    CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);

    CREATE TABLE IF NOT EXISTS user_plugin_secrets (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      plugin TEXT NOT NULL,
      name TEXT NOT NULL,
      ciphertext TEXT NOT NULL,
      iv TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      key_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, plugin, name)
    );
    CREATE TABLE IF NOT EXISTS shared_plugin_secrets (
      plugin TEXT NOT NULL,
      name TEXT NOT NULL,
      ciphertext TEXT NOT NULL,
      iv TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      key_version INTEGER NOT NULL DEFAULT 1,
      connected_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (plugin, name)
    );
    -- A session's GitHub proxy key, and the window its owner lent GitHub for (null = not lent).
    CREATE TABLE IF NOT EXISTS session_github_grants (
      thread_id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      secret_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS github_proxy_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL DEFAULT (datetime('now')),
      user_id INTEGER,
      thread_id TEXT,
      method TEXT NOT NULL,
      target TEXT NOT NULL,
      authed INTEGER NOT NULL,
      status INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_github_proxy_log_thread ON github_proxy_log(thread_id, ts);
    -- Per-pane key for personal connections (lib/sessions/connection-proxy.ts); only its hash is kept.
    CREATE TABLE IF NOT EXISTS session_connection_keys (
      thread_id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      secret_hash TEXT NOT NULL UNIQUE,
      workspace_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS connection_proxy_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL DEFAULT (datetime('now')),
      user_id INTEGER,
      thread_id TEXT,
      plugin TEXT NOT NULL,
      method TEXT NOT NULL,
      target TEXT NOT NULL,
      status INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_connection_proxy_log_thread ON connection_proxy_log(thread_id, ts);
    -- One "Connect with …" sign-in attempt (lib/connection-oauth.ts); single use, ten minutes.
    CREATE TABLE IF NOT EXISTS connection_oauth_states (
      state_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      plugin TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_user_plugin_secrets_user_plugin
      ON user_plugin_secrets(user_id, plugin);

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      storage_path TEXT NOT NULL,
      thumbnail_path TEXT,
      description TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_attachments_thread ON attachments(thread_id);

    CREATE TABLE IF NOT EXISTS skill_usage (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      skill_id TEXT NOT NULL,
      agent_id TEXT,
      workspace_id TEXT,
      count INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, skill_id, agent_id, workspace_id)
    );
    CREATE INDEX IF NOT EXISTS idx_skill_usage_user ON skill_usage(user_id, count DESC);

    -- Disk-backed session workspaces. Virtual workspaces have no row —
    -- threads.workspace_id IS NULL means the implicit virtual workspace.
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('linked', 'managed')),
      root_path TEXT NOT NULL,
      manifest_id TEXT,
      agent_id TEXT,
      status TEXT NOT NULL DEFAULT 'ready'
        CHECK (status IN ('building', 'ready', 'error', 'archived')),
      meta TEXT DEFAULT '{}',
      created_by INTEGER REFERENCES users(id),
      created_at TEXT DEFAULT (datetime('now')),
      last_used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_workspaces_status ON workspaces(status);

    -- Thin cache of filesystem agents. Source of truth stays in context/agents/<slug>/.
    -- syncAgents() in plugins/feeds walks the filesystem and upserts here.
    -- Folder absence → active = 0 (soft-delete); folder return → active = 1.
    CREATE TABLE IF NOT EXISTS agents (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'shared' CHECK (scope IN ('shared', 'user')),
      owner_id INTEGER REFERENCES users(id),
      emoji TEXT,
      accent_color TEXT,
      feeds_enabled INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      synced_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_agents_scope ON agents(scope, owner_id);
    CREATE INDEX IF NOT EXISTS idx_agents_active ON agents(active);

    -- Canonical feed records, deduped across all subscribers.
    -- last_hash: hash of last-seen feed body, used to skip processing on refresh.
    CREATE TABLE IF NOT EXISTS feeds (
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL UNIQUE,
      title TEXT,
      site_url TEXT,
      feed_type TEXT CHECK (feed_type IN ('rss', 'atom', 'json')),
      last_fetched_at TEXT,
      last_status TEXT CHECK (last_status IN ('ok', 'error', 'empty')),
      last_error TEXT,
      last_hash TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Items within feeds. Content columns are NULL until read_url populates them.
    CREATE TABLE IF NOT EXISTS feed_items (
      id INTEGER PRIMARY KEY,
      feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
      guid TEXT NOT NULL,
      url TEXT NOT NULL,
      url_norm TEXT,
      title TEXT,
      author TEXT,
      published_at TEXT,
      summary TEXT,
      content_text TEXT,
      content_markdown TEXT,
      content_html TEXT,
      fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(feed_id, guid)
    );
    CREATE INDEX IF NOT EXISTS idx_feed_items_feed_published
      ON feed_items(feed_id, published_at DESC);

    -- Agent <-> Feed subscription join.
    -- priority: 1-10, higher = more important when research agent picks what to read.
    CREATE TABLE IF NOT EXISTS agent_feeds (
      agent_slug TEXT NOT NULL REFERENCES agents(slug) ON DELETE CASCADE,
      feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      enabled INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 5,
      favorite INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL DEFAULT 'read',
      watch_mode TEXT NOT NULL DEFAULT 'never' CHECK (watch_mode IN ('never', 'auto', 'always')),
      PRIMARY KEY (agent_slug, feed_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_feeds_feed ON agent_feeds(feed_id);

    -- Per-agent-per-feed reading state (last-seen pointer, run stats).
    CREATE TABLE IF NOT EXISTS agent_feed_state (
      agent_slug TEXT NOT NULL REFERENCES agents(slug) ON DELETE CASCADE,
      feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
      last_seen_item_id INTEGER REFERENCES feed_items(id) ON DELETE SET NULL,
      last_run_at TEXT,
      items_processed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (agent_slug, feed_id)
    );

    -- Per-agent skim strategy rotation.
    CREATE TABLE IF NOT EXISTS agent_reading_state (
      agent_slug TEXT PRIMARY KEY REFERENCES agents(slug) ON DELETE CASCADE,
      last_strategy INTEGER NOT NULL DEFAULT -1,
      updated_at TEXT
    );

    -- Per-event read log. Same agent can read same item multiple times at
    -- escalating depths (skim → read → deep). Each row captures the agent's
    -- interest score at that depth, so we can filter items by relevance and
    -- decide whether to escalate on the next cron pass.
    CREATE TABLE IF NOT EXISTS agent_reads (
      id INTEGER PRIMARY KEY,
      agent_slug TEXT NOT NULL REFERENCES agents(slug) ON DELETE CASCADE,
      feed_item_id INTEGER NOT NULL REFERENCES feed_items(id) ON DELETE CASCADE,
      read_mode TEXT NOT NULL CHECK (read_mode IN ('skim', 'read', 'deep')),
      interest_score REAL,           -- 0..10, agent's judgment of how interesting this is
      brief TEXT,                    -- short LLM note from the skim/read/deep
      read_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_agent_reads_agent_time
      ON agent_reads(agent_slug, read_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_reads_item ON agent_reads(feed_item_id);
    -- idx_agent_reads_interest is created in the migration block below,
    -- AFTER the interest_score column is added to existing DBs.

    -- Research notes — first-class atomic output (summary / highlight / take).
    -- Downstream composition skills query these as primary sources.
    CREATE TABLE IF NOT EXISTS agent_notes (
      id INTEGER PRIMARY KEY,
      agent_slug TEXT NOT NULL REFERENCES agents(slug) ON DELETE CASCADE,
      feed_item_id INTEGER REFERENCES feed_items(id) ON DELETE SET NULL,
      type TEXT NOT NULL CHECK (type IN ('summary', 'highlight', 'take')),
      content TEXT NOT NULL,
      metadata TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_agent_notes_agent_type
      ON agent_notes(agent_slug, type, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_notes_item ON agent_notes(feed_item_id);

    -- Published artifacts: snapshots of thread artifacts made available at a
    -- stable /artifacts/<short_code> URL. v2: bundles. Files live on disk
    -- at <DATA_DIR>/published-artifacts/<short_code>/; the DB row is just
    -- metadata (title, visibility, root file name, byte/file counts).
    CREATE TABLE IF NOT EXISTS published_artifacts (
      short_code TEXT PRIMARY KEY,
      source_artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
      source_thread_id TEXT,
      title TEXT NOT NULL,
      root_path TEXT NOT NULL DEFAULT 'index.html',
      file_count INTEGER NOT NULL DEFAULT 0,
      total_bytes INTEGER NOT NULL DEFAULT 0,
      visibility TEXT NOT NULL DEFAULT 'public'
        CHECK (visibility IN ('public', 'private')),
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      view_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_published_visibility
      ON published_artifacts(visibility);
    CREATE INDEX IF NOT EXISTS idx_published_source
      ON published_artifacts(source_artifact_id);
    CREATE INDEX IF NOT EXISTS idx_published_updated
      ON published_artifacts(updated_at DESC);

    -- Published bundles a chat or session works on, shown in its Artifacts view.
    CREATE TABLE IF NOT EXISTS thread_published_links (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      short_code TEXT NOT NULL REFERENCES published_artifacts(short_code) ON DELETE CASCADE,
      linked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      linked_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (thread_id, short_code)
    );
    CREATE INDEX IF NOT EXISTS idx_thread_published_links_code
      ON thread_published_links(short_code);

  `);

  // ─── published_artifacts v1 → v2 migration ───
  // v1 stored content inline in the table (content/content_type/render_mode).
  // v2 stores bundles on disk; the row is just metadata. Migrate any existing
  // rows by writing their inline content to <DATA_DIR>/published-artifacts/
  // <short_code>/index.html (or similar) and recording it as a 1-file bundle.
  // Then drop the legacy columns.
  const paCols = db.prepare("PRAGMA table_info(published_artifacts)").all() as Array<{
    name: string;
  }>;
  if (!paCols.find((c) => c.name === "root_path")) {
    db.exec("ALTER TABLE published_artifacts ADD COLUMN root_path TEXT NOT NULL DEFAULT 'index.html'");
  }
  if (!paCols.find((c) => c.name === "file_count")) {
    db.exec("ALTER TABLE published_artifacts ADD COLUMN file_count INTEGER NOT NULL DEFAULT 0");
  }
  if (!paCols.find((c) => c.name === "total_bytes")) {
    db.exec("ALTER TABLE published_artifacts ADD COLUMN total_bytes INTEGER NOT NULL DEFAULT 0");
  }
  const sckCols = db.prepare("PRAGMA table_info(session_connection_keys)").all() as Array<{ name: string }>;
  if (!sckCols.find((c) => c.name === "workspace_id")) {
    db.exec("ALTER TABLE session_connection_keys ADD COLUMN workspace_id TEXT");
  }

  const hasLegacyContent = paCols.some((c) => c.name === "content");
  if (hasLegacyContent) {
    // Lazy-require fs/path so importing this module in non-Node contexts
    // doesn't blow up. (The DB layer is server-only anyway.)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("node:fs") as typeof import("node:fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pathMod = require("node:path") as typeof import("node:path");
    const bundleRoot = pathMod.join(appConfig.paths.dataDir, "published-artifacts");
    fs.mkdirSync(bundleRoot, { recursive: true });

    const legacyRows = db
      .prepare(
        "SELECT short_code, content, content_type FROM published_artifacts WHERE file_count = 0",
      )
      .all() as Array<{ short_code: string; content: string; content_type: string }>;

    for (const row of legacyRows) {
      const dir = pathMod.join(bundleRoot, row.short_code);
      try {
        fs.mkdirSync(dir, { recursive: true });
        const filename =
          row.content_type === "markdown"
            ? "index.md"
            : row.content_type === "code" || row.content_type === "plain-text"
              ? "content.txt"
              : "index.html";
        const target = pathMod.join(dir, filename);
        // Don't clobber if the file already exists (idempotent rerun).
        if (!fs.existsSync(target)) {
          fs.writeFileSync(target, row.content ?? "", "utf-8");
        }
        const bytes = Buffer.byteLength(row.content ?? "", "utf-8");
        db.prepare(
          "UPDATE published_artifacts SET root_path = ?, file_count = 1, total_bytes = ? WHERE short_code = ?",
        ).run(filename, bytes, row.short_code);
      } catch (e) {
        console.warn(
          `[db] Failed to migrate published_artifact ${row.short_code}: ${(e as Error).message}`,
        );
      }
    }

    // Drop legacy columns. SQLite 3.35+ supports DROP COLUMN.
    try {
      db.exec("ALTER TABLE published_artifacts DROP COLUMN content");
    } catch { /* already gone */ }
    try {
      db.exec("ALTER TABLE published_artifacts DROP COLUMN content_type");
    } catch { /* already gone */ }
    try {
      db.exec("ALTER TABLE published_artifacts DROP COLUMN render_mode");
    } catch { /* already gone */ }
  }

  // Migrations: add columns that may not exist on older DBs
  const agentCols = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  if (!agentCols.find((c) => c.name === "shared_with")) {
    db.exec("ALTER TABLE agents ADD COLUMN shared_with TEXT");
  }
  const cols = db.prepare("PRAGMA table_info(threads)").all() as Array<{
    name: string;
  }>;
  if (!cols.find((c) => c.name === "context_summary")) {
    db.exec("ALTER TABLE threads ADD COLUMN context_summary TEXT");
  }
  if (!cols.find((c) => c.name === "context_summary_version")) {
    db.exec("ALTER TABLE threads ADD COLUMN context_summary_version INTEGER DEFAULT 0");
  }
  if (!cols.find((c) => c.name === "context_summary_at")) {
    db.exec("ALTER TABLE threads ADD COLUMN context_summary_at TEXT");
  }
  if (!cols.find((c) => c.name === "context_compaction")) {
    db.exec("ALTER TABLE threads ADD COLUMN context_compaction TEXT");
  }
  if (!cols.find((c) => c.name === "starred")) {
    db.exec("ALTER TABLE threads ADD COLUMN starred INTEGER DEFAULT 0");
  }
  const attCols = db.prepare("PRAGMA table_info(attachments)").all() as Array<{
    name: string;
  }>;
  if (!attCols.find((c) => c.name === "thumbnail_path")) {
    db.exec("ALTER TABLE attachments ADD COLUMN thumbnail_path TEXT");
  }
  if (!attCols.find((c) => c.name === "description")) {
    db.exec("ALTER TABLE attachments ADD COLUMN description TEXT");
  }
  // Screen recordings: quick|hq, when the video is due to be removed, and when it was.
  if (!attCols.find((c) => c.name === "recording")) {
    db.exec("ALTER TABLE attachments ADD COLUMN recording TEXT");
  }
  if (!attCols.find((c) => c.name === "expires_at")) {
    db.exec("ALTER TABLE attachments ADD COLUMN expires_at TEXT");
  }
  if (!attCols.find((c) => c.name === "media_removed_at")) {
    db.exec("ALTER TABLE attachments ADD COLUMN media_removed_at TEXT");
  }
  const msgCols = db.prepare("PRAGMA table_info(messages)").all() as Array<{
    name: string;
  }>;
  if (!msgCols.find((c) => c.name === "usage")) {
    db.exec("ALTER TABLE messages ADD COLUMN usage TEXT");
  }
  const artCols = db.prepare("PRAGMA table_info(artifacts)").all() as Array<{
    name: string;
  }>;
  if (!artCols.find((c) => c.name === "is_primary")) {
    db.exec("ALTER TABLE artifacts ADD COLUMN is_primary INTEGER DEFAULT 0");
  }
  if (!artCols.find((c) => c.name === "render_mode")) {
    db.exec("ALTER TABLE artifacts ADD COLUMN render_mode TEXT");
  }
  const userCols = db.prepare("PRAGMA table_info(users)").all() as Array<{
    name: string;
  }>;
  if (!userCols.find((c) => c.name === "cli_api_key")) {
    db.exec("ALTER TABLE users ADD COLUMN cli_api_key TEXT");
  }
  // Set on admin-created users outside the allowed domains (Manage → Users); lets them past the Google domain allowlist.
  if (!userCols.find((c) => c.name === "invited")) {
    db.exec("ALTER TABLE users ADD COLUMN invited INTEGER NOT NULL DEFAULT 0");
  }
  // Capabilities are granular grants layered on top of the binary admin role.
  // Stored as a JSON array of short strings (e.g. ["manage_feeds"]). Admin
  // implicitly carries every capability — never check both.
  if (!userCols.find((c) => c.name === "capabilities")) {
    db.exec("ALTER TABLE users ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]'");
  }
  // Response passes: per-user verification toggle + agent message format
  // (markdown | html | auto). See lib/response-passes.ts.
  if (!userCols.find((c) => c.name === "verification_pass")) {
    db.exec("ALTER TABLE users ADD COLUMN verification_pass INTEGER DEFAULT 0");
  }
  if (!userCols.find((c) => c.name === "message_format")) {
    db.exec("ALTER TABLE users ADD COLUMN message_format TEXT DEFAULT 'markdown'");
  }
  const threadCols2 = db.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string }>;
  if (!threadCols2.find((c) => c.name === "writing_style_id")) {
    db.exec("ALTER TABLE threads ADD COLUMN writing_style_id TEXT");
  }
  if (!threadCols2.find((c) => c.name === "mode")) {
    db.exec("ALTER TABLE threads ADD COLUMN mode TEXT DEFAULT 'chat'");
  }
  if (!threadCols2.find((c) => c.name === "reasoning_level")) {
    db.exec("ALTER TABLE threads ADD COLUMN reasoning_level TEXT");
  }
  if (!threadCols2.find((c) => c.name === "agent_id")) {
    db.exec("ALTER TABLE threads ADD COLUMN agent_id TEXT");
  }
  if (!threadCols2.find((c) => c.name === "workspace_id")) {
    db.exec("ALTER TABLE threads ADD COLUMN workspace_id TEXT REFERENCES workspaces(id)");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_threads_workspace_updated ON threads(workspace_id, updated_at)");
  // 1 renamed by the user, 0 generated, NULL unknown (older rows); /clear resets only 0.
  if (!threadCols2.find((c) => c.name === "title_manual")) {
    db.exec("ALTER TABLE threads ADD COLUMN title_manual INTEGER");
  }
  // Inbox: when the agent last replied and what the last message said.
  if (!threadCols2.find((c) => c.name === "last_reply_at")) {
    db.exec("ALTER TABLE threads ADD COLUMN last_reply_at TEXT");
  }
  if (!threadCols2.find((c) => c.name === "last_preview")) {
    db.exec("ALTER TABLE threads ADD COLUMN last_preview TEXT");
  }
  if (!threadCols2.find((c) => c.name === "last_role")) {
    db.exec("ALTER TABLE threads ADD COLUMN last_role TEXT");
  }
  if (!threadCols2.find((c) => c.name === "last_model")) {
    db.exec("ALTER TABLE threads ADD COLUMN last_model TEXT");
  }
  // Smart titles (chat.smart_titles): 1 from the first prompt, 2 refined from the first reply; any other title write clears it.
  if (!threadCols2.find((c) => c.name === "title_smart")) {
    db.exec("ALTER TABLE threads ADD COLUMN title_smart INTEGER");
  }
  // Wrong-project check: when it ran, the project it suggested, and whether the user answered.
  if (!threadCols2.find((c) => c.name === "project_checked_at")) {
    db.exec("ALTER TABLE threads ADD COLUMN project_checked_at TEXT");
  }
  if (!threadCols2.find((c) => c.name === "project_suggestion")) {
    db.exec("ALTER TABLE threads ADD COLUMN project_suggestion TEXT");
  }
  if (!threadCols2.find((c) => c.name === "project_suggestion_dismissed")) {
    db.exec("ALTER TABLE threads ADD COLUMN project_suggestion_dismissed INTEGER");
  }
  // Team readers (chat.team_read): 1 = private, 0 = opened, NULL = default (private when the owner is an admin).
  if (!threadCols2.find((c) => c.name === "is_private")) {
    db.exec("ALTER TABLE threads ADD COLUMN is_private INTEGER");
  }
  repairIsPrivateColumn(db);
  // Per-user inbox state: seen marker, forced unread, archive.
  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_marks (
      user_id INTEGER NOT NULL,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      seen_at TEXT,
      unread INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT,
      PRIMARY KEY (user_id, thread_id)
    );
    CREATE INDEX IF NOT EXISTS idx_thread_marks_thread ON thread_marks(thread_id);
  `);
  backfillInboxRows(db);
  const skillUsageCols = db.prepare("PRAGMA table_info(skill_usage)").all() as Array<{ name: string }>;
  if (skillUsageCols.length > 0 && !skillUsageCols.find((c) => c.name === "agent_id")) {
    db.exec("ALTER TABLE skill_usage ADD COLUMN agent_id TEXT");
  }
  if (skillUsageCols.length > 0 && !skillUsageCols.find((c) => c.name === "workspace_id")) {
    db.exec("ALTER TABLE skill_usage ADD COLUMN workspace_id TEXT");
  }
  const skillUsageCols2 = db.prepare("PRAGMA table_info(skill_usage)").all() as Array<{ name: string; pk: number }>;
  const skillUsagePk = skillUsageCols2.filter((c) => c.pk > 0).map((c) => c.name);
  if (skillUsageCols2.length > 0 && !skillUsagePk.includes("agent_id")) {
    db.exec(`
      DROP INDEX IF EXISTS idx_skill_usage_user;
      ALTER TABLE skill_usage RENAME TO skill_usage_legacy;
      CREATE TABLE skill_usage (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        skill_id TEXT NOT NULL,
        agent_id TEXT,
        workspace_id TEXT,
        count INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, skill_id, agent_id, workspace_id)
      );
      INSERT INTO skill_usage (user_id, skill_id, agent_id, workspace_id, count, last_used_at)
      SELECT user_id, skill_id, NULL, NULL, SUM(count), MAX(last_used_at)
        FROM skill_usage_legacy
       GROUP BY user_id, skill_id;
      DROP TABLE skill_usage_legacy;
      CREATE INDEX IF NOT EXISTS idx_skill_usage_user ON skill_usage(user_id, count DESC);
    `);
  }
  const projCols = db.prepare("PRAGMA table_info(projects)").all() as Array<{
    name: string;
  }>;
  if (!projCols.find((c) => c.name === "user_id")) {
    db.exec("ALTER TABLE projects ADD COLUMN user_id INTEGER DEFAULT 1");
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id)",
    );
  }
  // One line about the project; the wrong-project check reads it.
  if (!projCols.find((c) => c.name === "description")) {
    db.exec("ALTER TABLE projects ADD COLUMN description TEXT");
  }

  // Feeds plugin migrations: agent_reads gained interest_score + brief
  // after the initial schema landed. Idempotent ALTER.
  const arCols = db.prepare("PRAGMA table_info(agent_reads)").all() as Array<{
    name: string;
  }>;
  if (arCols.length > 0 && !arCols.find((c) => c.name === "interest_score")) {
    db.exec("ALTER TABLE agent_reads ADD COLUMN interest_score REAL");
  }
  if (arCols.length > 0 && !arCols.find((c) => c.name === "brief")) {
    db.exec("ALTER TABLE agent_reads ADD COLUMN brief TEXT");
  }
  if (arCols.length > 0 && !arCols.find((c) => c.name === "surprise_score")) {
    db.exec("ALTER TABLE agent_reads ADD COLUMN surprise_score REAL");
  }
  // Model that actually served the read (after any fallback); null for rows before it was recorded.
  if (arCols.length > 0 && !arCols.find((c) => c.name === "model")) {
    db.exec("ALTER TABLE agent_reads ADD COLUMN model TEXT");
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_agent_reads_interest ON agent_reads(agent_slug, interest_score DESC, read_at DESC)",
  );
  // Point-lookup index for the per-item correlated subqueries in listAgentItems.
  // Without it (and without stats) the planner walks every read of the agent
  // per feed item — the Feeds "Top" view took 15s+ and blocked the event loop.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_agent_reads_agent_item ON agent_reads(agent_slug, feed_item_id)",
  );
  // Keep persisted planner stats instead of scanning every read on each boot.
  const hasStatsTable = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'").get();
  if (!hasStatsTable || !db.prepare("SELECT 1 FROM sqlite_stat1 WHERE tbl = 'agent_reads' AND idx = 'idx_agent_reads_agent_item' LIMIT 1").get()) {
    db.exec("ANALYZE agent_reads");
  }

  // feed_items gained quality/word-count tracking so the UI can flag thin
  // or paywalled articles in the list without re-running the extractor.
  const fiCols = db.prepare("PRAGMA table_info(feed_items)").all() as Array<{
    name: string;
  }>;
  if (fiCols.length > 0 && !fiCols.find((c) => c.name === "content_quality")) {
    db.exec("ALTER TABLE feed_items ADD COLUMN content_quality TEXT");
  }
  if (fiCols.length > 0 && !fiCols.find((c) => c.name === "word_count")) {
    db.exec("ALTER TABLE feed_items ADD COLUMN word_count INTEGER");
  }
  if (fiCols.length > 0 && !fiCols.find((c) => c.name === "content_markdown")) {
    db.exec("ALTER TABLE feed_items ADD COLUMN content_markdown TEXT");
  }
  if (fiCols.length > 0 && !fiCols.find((c) => c.name === "site_name")) {
    db.exec("ALTER TABLE feed_items ADD COLUMN site_name TEXT");
  }
  if (fiCols.length > 0 && !fiCols.find((c) => c.name === "final_url")) {
    db.exec("ALTER TABLE feed_items ADD COLUMN final_url TEXT");
  }
  if (fiCols.length > 0 && !fiCols.find((c) => c.name === "url_norm")) {
    db.exec("ALTER TABLE feed_items ADD COLUMN url_norm TEXT");
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_feed_items_url_norm ON feed_items(url_norm)",
  );
  const backfillUrlNorm = db.transaction((rows: Array<{ id: number; url: string }>) => {
    const update = db.prepare("UPDATE feed_items SET url_norm = ? WHERE id = ?");
    for (const row of rows) update.run(normalizeItemUrl(row.url), row.id);
  });
  while (true) {
    const rows = db
      .prepare("SELECT id, url FROM feed_items WHERE url_norm IS NULL LIMIT 500")
      .all() as Array<{ id: number; url: string }>;
    if (rows.length === 0) break;
    backfillUrlNorm(rows);
  }

  const afCols = db.prepare("PRAGMA table_info(agent_feeds)").all() as Array<{
    name: string;
  }>;
  if (afCols.length > 0 && !afCols.find((c) => c.name === "favorite")) {
    db.exec("ALTER TABLE agent_feeds ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0");
  }
  if (afCols.length > 0 && !afCols.find((c) => c.name === "mode")) {
    db.exec("ALTER TABLE agent_feeds ADD COLUMN mode TEXT NOT NULL DEFAULT 'read'");
  }
  ensureFeedWatchSchema(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS feed_item_features (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_slug TEXT NOT NULL REFERENCES agents(slug) ON DELETE CASCADE,
      url TEXT NOT NULL,
      url_norm TEXT NOT NULL,
      title TEXT,
      post_url TEXT NOT NULL,
      post_title TEXT,
      featured_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(agent_slug, url_norm, post_url)
    );
    CREATE INDEX IF NOT EXISTS idx_feed_item_features_agent_url
      ON feed_item_features(agent_slug, url_norm);
  `);

  // Digest posts: one row per markdown post written from an agent's reading
  // history, plus a ledger of the items each post covered.
  db.exec(`
    CREATE TABLE IF NOT EXISTS digest_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_slug TEXT NOT NULL REFERENCES agents(slug) ON DELETE CASCADE,
      stream TEXT NOT NULL,
      title TEXT NOT NULL,
      path TEXT,
      post_url TEXT,
      model TEXT,
      window_start TEXT NOT NULL,
      candidate_count INTEGER NOT NULL DEFAULT 0,
      item_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_digest_posts_stream
      ON digest_posts(agent_slug, stream, created_at DESC);

    CREATE TABLE IF NOT EXISTS digest_post_items (
      post_id INTEGER NOT NULL REFERENCES digest_posts(id) ON DELETE CASCADE,
      agent_slug TEXT NOT NULL,
      stream TEXT NOT NULL,
      feed_item_id INTEGER REFERENCES feed_items(id) ON DELETE SET NULL,
      url TEXT NOT NULL,
      url_norm TEXT NOT NULL,
      title TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (post_id, url_norm)
    );
    CREATE INDEX IF NOT EXISTS idx_digest_post_items_ledger
      ON digest_post_items(agent_slug, stream, url_norm);
  `);

  // External-content FTS indexes mirror feed items and agent notes via triggers.
  const hasFeedItemsFts = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'feed_items_fts'")
    .get();
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS feed_items_fts USING fts5(
      title, summary, content_text, content='feed_items', content_rowid='id'
    );
    CREATE TRIGGER IF NOT EXISTS feed_items_fts_ai AFTER INSERT ON feed_items BEGIN
      INSERT INTO feed_items_fts(rowid, title, summary, content_text)
      VALUES (new.id, new.title, new.summary, new.content_text);
    END;
    CREATE TRIGGER IF NOT EXISTS feed_items_fts_ad AFTER DELETE ON feed_items BEGIN
      INSERT INTO feed_items_fts(feed_items_fts, rowid, title, summary, content_text)
      VALUES ('delete', old.id, old.title, old.summary, old.content_text);
    END;
    CREATE TRIGGER IF NOT EXISTS feed_items_fts_au AFTER UPDATE ON feed_items BEGIN
      INSERT INTO feed_items_fts(feed_items_fts, rowid, title, summary, content_text)
      VALUES ('delete', old.id, old.title, old.summary, old.content_text);
      INSERT INTO feed_items_fts(rowid, title, summary, content_text)
      VALUES (new.id, new.title, new.summary, new.content_text);
    END;
  `);
  if (!hasFeedItemsFts) {
    db.exec("INSERT INTO feed_items_fts(feed_items_fts) VALUES('rebuild')");
  }

  const hasAgentNotesFts = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_notes_fts'")
    .get();
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS agent_notes_fts USING fts5(
      content, content='agent_notes', content_rowid='id'
    );
    CREATE TRIGGER IF NOT EXISTS agent_notes_fts_ai AFTER INSERT ON agent_notes BEGIN
      INSERT INTO agent_notes_fts(rowid, content) VALUES (new.id, new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS agent_notes_fts_ad AFTER DELETE ON agent_notes BEGIN
      INSERT INTO agent_notes_fts(agent_notes_fts, rowid, content)
      VALUES ('delete', old.id, old.content);
    END;
    CREATE TRIGGER IF NOT EXISTS agent_notes_fts_au AFTER UPDATE ON agent_notes BEGIN
      INSERT INTO agent_notes_fts(agent_notes_fts, rowid, content)
      VALUES ('delete', old.id, old.content);
      INSERT INTO agent_notes_fts(rowid, content) VALUES (new.id, new.content);
    END;
  `);
  if (!hasAgentNotesFts) {
    db.exec("INSERT INTO agent_notes_fts(agent_notes_fts) VALUES('rebuild')");
  }

  // Feed health: error-cooldown ladder + quarantine. consecutive_errors
  // drives the cooldown schedule in refreshFeed;
  // quarantined feeds are skipped until manually re-enabled.
  const feedCols = db.prepare("PRAGMA table_info(feeds)").all() as Array<{
    name: string;
  }>;
  if (feedCols.length > 0 && !feedCols.find((c) => c.name === "consecutive_errors")) {
    db.exec("ALTER TABLE feeds ADD COLUMN consecutive_errors INTEGER NOT NULL DEFAULT 0");
  }
  if (feedCols.length > 0 && !feedCols.find((c) => c.name === "cooldown_until")) {
    db.exec("ALTER TABLE feeds ADD COLUMN cooldown_until TEXT");
  }
  if (feedCols.length > 0 && !feedCols.find((c) => c.name === "quarantined")) {
    db.exec("ALTER TABLE feeds ADD COLUMN quarantined INTEGER NOT NULL DEFAULT 0");
  }

  // Per-agent reading list. URLs the agent queued for later (during chat
  // or while reading a feed item). Drained by the same cron that runs
  // feed skim/read/deep passes. The "Reading List" feed (one row in
  // `feeds`, url='internal://reading-list') backs the underlying
  // feed_items rows so reads flow through the same pipeline.
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_reading_list (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_slug TEXT NOT NULL REFERENCES agents(slug) ON DELETE CASCADE,
      url TEXT NOT NULL,
      source TEXT,
      why TEXT,
      priority INTEGER NOT NULL DEFAULT 5,
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'read', 'skipped', 'expired')),
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      added_in_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
      processed_at TEXT,
      feed_item_id INTEGER REFERENCES feed_items(id) ON DELETE SET NULL,
      skip_reason TEXT,
      UNIQUE (agent_slug, url)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_reading_list_pick
      ON agent_reading_list(agent_slug, status, priority DESC, added_at);
    CREATE INDEX IF NOT EXISTS idx_agent_reading_list_status
      ON agent_reading_list(status, added_at);
  `);

  // Scheduler tables were added after the core and feed schema migrations.
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      job_type TEXT NOT NULL,
      schedule_kind TEXT NOT NULL,
      schedule_expr TEXT,
      interval_seconds INTEGER,
      anchor_at TEXT,
      timezone TEXT,
      config TEXT NOT NULL DEFAULT '{}',
      version INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 0,
      paused_note TEXT,
      next_run_at TEXT,
      last_run_at TEXT,
      last_success_at TEXT,
      last_status TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      ai_description TEXT,
      ai_description_hash TEXT,
      ai_described_at TEXT,
      ai_description_model TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_due ON scheduled_jobs(enabled, next_run_at);

    CREATE TABLE IF NOT EXISTS job_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL,
      job_name TEXT NOT NULL,
      job_type TEXT NOT NULL,
      job_version INTEGER,
      config_snapshot TEXT,
      trigger TEXT NOT NULL,
      requested_by TEXT,
      scheduled_for TEXT,
      status TEXT NOT NULL,
      runner_id TEXT,
      heartbeat_at TEXT,
      started_at TEXT,
      finished_at TEXT,
      duration_ms INTEGER,
      summary TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_job_runs_slot ON job_runs(job_id, scheduled_for) WHERE scheduled_for IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_job_runs_history ON job_runs(job_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_job_runs_active ON job_runs(status) WHERE status IN ('queued','running');

    CREATE TABLE IF NOT EXISTS scheduler_state (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS scheduler_locks (
      name TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      acquired_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    -- Install-wide feature flags (lib/features.ts). enabled is the admin's
    -- override (NULL = follow the default); grandfathered marks features the
    -- install was already using when the flag first appeared.
    CREATE TABLE IF NOT EXISTS feature_flags (
      id TEXT PRIMARY KEY,
      enabled INTEGER,
      grandfathered INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT,
      updated_at TEXT
    );
  `);

  const scheduledJobCols = db.prepare("PRAGMA table_info(scheduled_jobs)").all() as Array<{
    name: string;
  }>;
  if (!scheduledJobCols.find((c) => c.name === "ai_description")) {
    db.exec("ALTER TABLE scheduled_jobs ADD COLUMN ai_description TEXT");
  }
  if (!scheduledJobCols.find((c) => c.name === "ai_description_hash")) {
    db.exec("ALTER TABLE scheduled_jobs ADD COLUMN ai_description_hash TEXT");
  }
  if (!scheduledJobCols.find((c) => c.name === "ai_described_at")) {
    db.exec("ALTER TABLE scheduled_jobs ADD COLUMN ai_described_at TEXT");
  }
  if (!scheduledJobCols.find((c) => c.name === "ai_description_model")) {
    db.exec("ALTER TABLE scheduled_jobs ADD COLUMN ai_description_model TEXT");
  }

  const schedulerJobs = db
    .prepare("SELECT COUNT(*) AS count FROM scheduled_jobs")
    .get() as { count: number };
  if (schedulerJobs.count === 0) {
    const anchor = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO scheduled_jobs
        (name, job_type, schedule_kind, schedule_expr, interval_seconds,
         anchor_at, timezone, config, enabled, next_run_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    db.transaction(() => {
      insert.run(
        "Feeds cycle",
        "feeds:cycle",
        "cron",
        "10 * * * *",
        null,
        null,
        "UTC",
        "{}",
        0,
        null,
      );
      insert.run(
        "Workspace prune",
        "workspace:prune",
        "interval",
        null,
        21600,
        anchor,
        null,
        "{}",
        1,
        new Date(Date.now() + 21_600_000).toISOString(),
      );
      insert.run(
        "Refresh agent interests",
        "feeds:refresh_interests",
        "cron",
        "30 6 * * *",
        null,
        null,
        "UTC",
        "{}",
        0,
        null,
      );
    })();
  }

  // Idle harness sessions hold a few hundred MB each; end ones untouched for 3 days.
  // The job only runs while the sessions feature is on. Seeded once (marker
  // written last, in one transaction), so deleting the job sticks.
  const idleCloseSeeded = db.prepare("SELECT 1 FROM scheduler_state WHERE key = 'seeded:sessions:idle_close'").get();
  if (!idleCloseSeeded) {
    db.transaction(() => {
      const hasIdleCloseJob = db
        .prepare("SELECT COUNT(*) AS count FROM scheduled_jobs WHERE job_type = ?")
        .get("sessions:idle_close") as { count: number };
      if (hasIdleCloseJob.count === 0) {
        db.prepare(
          `INSERT INTO scheduled_jobs
            (name, job_type, schedule_kind, schedule_expr, interval_seconds,
             anchor_at, timezone, config, enabled, next_run_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          "End idle sessions",
          "sessions:idle_close",
          "interval",
          null,
          3600,
          new Date().toISOString(),
          null,
          JSON.stringify({ idleDays: 3 }),
          1,
          new Date(Date.now() + 3_600_000).toISOString(),
        );
      }
      db.prepare("INSERT OR IGNORE INTO scheduler_state (key, value) VALUES ('seeded:sessions:idle_close', ?)").run(new Date().toISOString());
    })();
  }

  // Removes quick screen recordings' videos once they expire (transcripts stay). Daily,
  // whether or not chat.screen_record is still on. Seeded once, so deleting the job sticks.
  const recordingPruneSeeded = db.prepare("SELECT 1 FROM scheduler_state WHERE key = 'seeded:recordings:prune'").get();
  if (!recordingPruneSeeded) {
    db.transaction(() => {
      const has = db.prepare("SELECT COUNT(*) AS count FROM scheduled_jobs WHERE job_type = ?").get("recordings:prune") as { count: number };
      if (has.count === 0) {
        db.prepare(
          `INSERT INTO scheduled_jobs
            (name, job_type, schedule_kind, schedule_expr, interval_seconds,
             anchor_at, timezone, config, enabled, next_run_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          "Remove expired screen recordings",
          "recordings:prune",
          "interval",
          null,
          86400,
          new Date().toISOString(),
          null,
          "{}",
          1,
          new Date(Date.now() + 3_600_000).toISOString(),
        );
      }
      db.prepare("INSERT OR IGNORE INTO scheduler_state (key, value) VALUES ('seeded:recordings:prune', ?)").run(new Date().toISOString());
    })();
  }

  // Weekly reading digest was added after the initial scheduler seed above,
  // so databases that already had scheduled_jobs rows never got it from the
  // count===0 branch. Insert it once, disabled, if missing — same freshness-
  // gated-daily-cron shape as refresh_interests (the job itself no-ops per
  // agent inside its 7-day window).
  const hasDigestJob = db
    .prepare("SELECT COUNT(*) AS count FROM scheduled_jobs WHERE job_type = ?")
    .get("feeds:weekly_digest") as { count: number };
  if (hasDigestJob.count === 0) {
    db.prepare(
      `INSERT INTO scheduled_jobs
        (name, job_type, schedule_kind, schedule_expr, interval_seconds,
         anchor_at, timezone, config, enabled, next_run_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "Weekly reading digest",
      "feeds:weekly_digest",
      "cron",
      "45 6 * * *",
      null,
      null,
      "UTC",
      "{}",
      0,
      null,
    );
  }

  ensureWorkspaceFileVersionsSchema(db);
  // Background job queue (ad-hoc + child runs); see lib/jobs/store.ts.
  ensureJobsSchema(db);
  ensureSessionsSchema(db);
  ensureOrchestratorSchema(db);
  ensurePushSchema(db);
  ensureWorkspacePublicationsSchema(db);

  // Users are created on first login. Operators who want a seed list can
  // run a local script against the DB — the core Stranger Agents repo does not
  // ship with any specific email addresses.
}

// ─── ID generation ───

/** Random base36 id from a CSPRNG; ids sit in URLs and must not be guessable. */
export function createId(length = 12): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

// ─── Project operations ───

export type DbProject = {
  id: string;
  user_id: number;
  name: string;
  icon: string | null;
  description?: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
};

export function listProjects(opts?: { userId?: number }): DbProject[] {
  if (opts?.userId) {
    return getDb()
      .prepare(
        "SELECT * FROM projects WHERE user_id = ? ORDER BY sort_order, name",
      )
      .all(opts.userId) as DbProject[];
  }
  return getDb()
    .prepare("SELECT * FROM projects ORDER BY sort_order, name")
    .all() as DbProject[];
}

export function getProject(id: string): DbProject | null {
  return (
    (getDb()
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(id) as DbProject) || null
  );
}

export function createProject(data: {
  id?: string;
  name: string;
  icon?: string;
  userId?: number;
}): DbProject {
  const id = data.id || createId();
  const now = new Date().toISOString();
  getDb()
    .prepare(
      "INSERT INTO projects (id, user_id, name, icon, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(id, data.userId || 1, data.name, data.icon || null, now, now);
  return getDb()
    .prepare("SELECT * FROM projects WHERE id = ?")
    .get(id) as DbProject;
}

export function updateProject(
  id: string,
  data: Partial<{ name: string; icon: string; description: string | null; sort_order: number }>,
): DbProject | null {
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (data.description !== undefined) {
    sets.push("description = ?");
    vals.push(data.description);
  }
  if (data.name !== undefined) {
    sets.push("name = ?");
    vals.push(data.name);
  }
  if (data.icon !== undefined) {
    sets.push("icon = ?");
    vals.push(data.icon);
  }
  if (data.sort_order !== undefined) {
    sets.push("sort_order = ?");
    vals.push(data.sort_order);
  }
  if (sets.length === 0) return null;
  sets.push("updated_at = ?");
  vals.push(new Date().toISOString());
  vals.push(id);
  getDb()
    .prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`)
    .run(...vals);
  return getDb()
    .prepare("SELECT * FROM projects WHERE id = ?")
    .get(id) as DbProject | null;
}

export function deleteProject(id: string): void {
  getDb().prepare("DELETE FROM projects WHERE id = ?").run(id);
}

// ─── Thread operations ───

export type DbThread = {
  id: string;
  user_id: number;
  project_id: string | null;
  title: string | null;
  title_manual?: number | null;
  model: string | null;
  skill_id: string | null;
  voice_id: string | null;
  writing_style_id: string | null;
  mode: string | null;
  reasoning_level: string | null;
  agent_id: string | null;
  workspace_id: string | null;
  shared: number;
  starred: number;
  context_summary: string | null;
  context_summary_version: number;
  context_summary_at: string | null;
  context_compaction: string | null;
  last_reply_at?: string | null;
  last_preview?: string | null;
  last_role?: string | null;
  last_model?: string | null;
  title_smart?: number | null;
  project_checked_at?: string | null;
  project_suggestion?: string | null;
  project_suggestion_dismissed?: number | null;
  is_private?: number | null;
  created_at: string;
  updated_at: string;
};

export function listThreads(opts?: {
  projectId?: string;
  userId?: number;
}): DbThread[] {
  let sql = "SELECT * FROM threads";
  const conditions: string[] = [];
  const vals: unknown[] = [];

  if (opts?.projectId !== undefined) {
    if (opts.projectId === "") {
      conditions.push("project_id IS NULL");
    } else {
      conditions.push("project_id = ?");
      vals.push(opts.projectId);
    }
  }
  if (opts?.userId) {
    conditions.push("user_id = ?");
    vals.push(opts.userId);
  }

  if (conditions.length > 0) {
    sql += " WHERE " + conditions.join(" AND ");
  }
  sql += " ORDER BY updated_at DESC";

  return getDb()
    .prepare(sql)
    .all(...vals) as DbThread[];
}

export function getThread(id: string): DbThread | null {
  return (
    (getDb()
      .prepare("SELECT * FROM threads WHERE id = ?")
      .get(id) as DbThread) || null
  );
}

export function createThread(data: {
  id?: string;
  title?: string;
  model?: string;
  userId?: number;
  projectId?: string;
  skillId?: string;
  voiceId?: string;
  agentId?: string | null;
  writingStyleId?: string | null;
  workspaceId?: string | null;
}): DbThread {
  // Ids become folder names under the uploads dir: never one that could leave it.
  if (data.id !== undefined && data.id !== "" && !isValidThreadId(data.id)) throw new Error("Invalid thread id");
  const id = data.id || createId();
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO threads (id, user_id, project_id, title, model, skill_id, voice_id, agent_id, writing_style_id, workspace_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      data.userId || 1,
      data.projectId || null,
      data.title || "New chat",
      data.model || "auto",
      data.skillId || null,
      data.voiceId || null,
      data.agentId ?? null,
      data.writingStyleId ?? null,
      data.workspaceId ?? null,
      now,
      now,
    );
  return getDb()
    .prepare("SELECT * FROM threads WHERE id = ?")
    .get(id) as DbThread;
}

const PROJECT_CHECK_FIELDS = new Set(["projectCheckedAt", "projectSuggestion", "projectSuggestionDismissed"]);

export function updateThread(
  id: string,
  data: Partial<{
    title: string;
    model: string;
    shared: number;
    starred: number;
    projectId: string | null;
    skillId: string;
    voiceId: string;
    writingStyleId: string | null;
    mode: string;
    reasoningLevel: string | null;
    agentId: string | null;
    workspaceId: string | null;
    contextSummary: string | null;
    contextSummaryVersion: number;
    contextSummaryAt: string | null;
    contextCompaction: string | null;
    titleManual: boolean;
    /** true = named from the first prompt, 2 = refined from the first reply. */
    titleSmart: boolean | 2;
    projectCheckedAt: string | null;
    projectSuggestion: string | null;
    projectSuggestionDismissed: boolean;
    isPrivate: boolean;
  }>,
): DbThread | null {
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (data.title !== undefined) {
    sets.push("title = ?");
    vals.push(data.title);
  }
  // Every reset path lands here; a smart-titles pass started before it must not write.
  if (data.title === "New chat") bumpTitleGeneration(id);
  // Only the title pass marks a title smart; any other title write (rename, placeholder, reset) clears it.
  if (data.titleSmart !== undefined || data.title !== undefined) {
    sets.push("title_smart = ?");
    vals.push(data.titleSmart === 2 ? 2 : data.titleSmart ? 1 : 0);
  }
  if (data.projectCheckedAt !== undefined) {
    sets.push("project_checked_at = ?");
    vals.push(data.projectCheckedAt);
  }
  if (data.projectSuggestion !== undefined) {
    sets.push("project_suggestion = ?");
    vals.push(data.projectSuggestion);
  }
  if (data.projectSuggestionDismissed !== undefined) {
    sets.push("project_suggestion_dismissed = ?");
    vals.push(data.projectSuggestionDismissed ? 1 : 0);
  }
  if (data.titleManual !== undefined) {
    sets.push("title_manual = ?");
    vals.push(data.titleManual ? 1 : 0);
  }
  if (data.model !== undefined) {
    sets.push("model = ?");
    vals.push(data.model);
  }
  if (data.shared !== undefined) {
    sets.push("shared = ?");
    vals.push(data.shared);
  }
  if (data.isPrivate !== undefined) {
    sets.push("is_private = ?");
    vals.push(data.isPrivate ? 1 : 0);
  }
  if (data.starred !== undefined) {
    sets.push("starred = ?");
    vals.push(data.starred);
  }
  if (data.projectId !== undefined) {
    sets.push("project_id = ?");
    vals.push(data.projectId);
  }
  if (data.skillId !== undefined) {
    sets.push("skill_id = ?");
    vals.push(data.skillId);
  }
  if (data.voiceId !== undefined) {
    sets.push("voice_id = ?");
    vals.push(data.voiceId);
  }
  if (data.writingStyleId !== undefined) {
    sets.push("writing_style_id = ?");
    vals.push(data.writingStyleId);
  }
  if (data.mode !== undefined) {
    sets.push("mode = ?");
    vals.push(data.mode);
  }
  if (data.reasoningLevel !== undefined) {
    sets.push("reasoning_level = ?");
    vals.push(data.reasoningLevel);
  }
  if (data.agentId !== undefined) {
    sets.push("agent_id = ?");
    vals.push(data.agentId);
  }
  if (data.workspaceId !== undefined) {
    sets.push("workspace_id = ?");
    vals.push(data.workspaceId);
  }
  if (data.contextSummary !== undefined) {
    sets.push("context_summary = ?");
    vals.push(data.contextSummary);
  }
  if (data.contextSummaryVersion !== undefined) {
    sets.push("context_summary_version = ?");
    vals.push(data.contextSummaryVersion);
  }
  if (data.contextSummaryAt !== undefined) {
    sets.push("context_summary_at = ?");
    vals.push(data.contextSummaryAt);
  }
  if (data.contextCompaction !== undefined) {
    sets.push("context_compaction = ?");
    vals.push(data.contextCompaction);
  }
  if (sets.length === 0) return null;
  // Wrong-project bookkeeping and the private mark alone aren't activity, so the chat keeps its place in lists.
  const changed = Object.keys(data).filter((k) => data[k as keyof typeof data] !== undefined);
  if (!changed.every((k) => PROJECT_CHECK_FIELDS.has(k) || k === "isPrivate")) {
    sets.push("updated_at = ?");
    vals.push(new Date().toISOString());
  }
  vals.push(id);
  getDb()
    .prepare(`UPDATE threads SET ${sets.join(", ")} WHERE id = ?`)
    .run(...vals);
  // Open inboxes show the title, so a rename reaches every client live.
  if (data.title !== undefined) publishInboxChange(id);
  return getDb()
    .prepare("SELECT * FROM threads WHERE id = ?")
    .get(id) as DbThread | null;
}

export function deleteThread(id: string): void {
  getDb().prepare("DELETE FROM threads WHERE id = ?").run(id);
  forgetTitleState(id);
}

// ─── Message operations ───

export type DbMessage = {
  id: string;
  thread_id: string;
  role: string;
  parts: string; // JSON
  usage?: string | null;
  created_at: string;
};

export function getMessagesForThread(threadId: string): DbMessage[] {
  return getDb()
    .prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at")
    .all(threadId) as DbMessage[];
}

export function threadHasMessages(threadId: string): boolean {
  return Boolean(getDb().prepare("SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1").get(threadId));
}

export function upsertMessage(data: {
  id: string;
  threadId: string;
  role: string;
  parts: unknown[];
  usage?: Record<string, unknown>;
}): void {
  const info = getDb()
    .prepare(
      `INSERT INTO messages (id, thread_id, role, parts, usage, created_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET parts = excluded.parts, usage = COALESCE(excluded.usage, messages.usage)
       WHERE messages.thread_id = excluded.thread_id`,
    )
    .run(
      data.id,
      data.threadId,
      data.role,
      JSON.stringify(boundToolPartsForPersistence(data.parts)),
      data.usage ? JSON.stringify(data.usage) : null,
    );
  if (info.changes === 0) {
    warnCrossThreadMessage(data.id, data.threadId);
    return;
  }
  recordThreadActivity(data.threadId, data.role, data.parts, typeof data.usage?.model === "string" ? data.usage.model : null);
}

/** Newest messages first, enough to step past a few trailing markers. */
const RECENT_FOR_PREVIEW = "SELECT role, parts FROM messages WHERE thread_id = ? AND role IN ('user', 'assistant') ORDER BY created_at DESC, rowid DESC LIMIT 8";

function refreshThreadPreview(threadId: string): void {
  const { preview, role } = pickPreview(getDb().prepare(RECENT_FOR_PREVIEW).all(threadId) as Array<{ role: string; parts: string }>);
  getDb().prepare("UPDATE threads SET last_preview = ?, last_role = ? WHERE id = ?").run(preview, role, threadId);
}

/**
 * One-time fill for threads from before the inbox columns existed (preview,
 * last model). Runs at startup so inbox reads never write.
 */
export function backfillInboxRows(db: Database.Database): void {
  const pending = db.prepare("SELECT id FROM threads WHERE last_preview IS NULL").all() as Array<{ id: string }>;
  if (pending.length === 0) return;
  const recent = db.prepare(RECENT_FOR_PREVIEW);
  const lastModel = db.prepare("SELECT json_extract(usage, '$.model') AS model FROM messages WHERE thread_id = ? AND role = 'assistant' AND usage IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1");
  const save = db.prepare("UPDATE threads SET last_preview = ?, last_role = ?, last_model = COALESCE(last_model, ?) WHERE id = ?");
  db.transaction(() => {
    for (const { id } of pending) {
      const { preview, role } = pickPreview(recent.all(id) as Array<{ role: string; parts: string }>);
      const model = (lastModel.get(id) as { model: string | null } | undefined)?.model ?? null;
      save.run(preview, role, model, id);
    }
  })();
}

/** Keep the inbox row current; an assistant message also counts as a reply and records its model. */
function recordThreadActivity(threadId: string, role: string, parts: unknown[], model: string | null): void {
  const preview = messagePreview(parts);
  if (role === "assistant") {
    getDb()
      .prepare("UPDATE threads SET last_preview = ?, last_role = ?, last_model = COALESCE(?, last_model), last_reply_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?")
      .run(preview, role, model, threadId);
  } else if (role === "user" && !isInboxMarker(role, preview)) {
    getDb().prepare("UPDATE threads SET last_preview = ?, last_role = ? WHERE id = ?").run(preview, role, threadId);
  } else {
    return;
  }
  publishInboxChange(threadId);
}

/** A message id that already belongs to another thread: the write was dropped. */
function warnCrossThreadMessage(messageId: string, threadId: string): void {
  console.warn(`[db] dropped write to message ${messageId} from thread ${threadId}: id belongs to another thread`);
}

export function bulkUpsertMessages(
  threadId: string,
  messages: Array<{ id: string; role: string; parts: unknown[] }>,
): void {
  const stmt = getDb().prepare(
    `INSERT INTO messages (id, thread_id, role, parts, created_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET parts = excluded.parts
     WHERE messages.thread_id = excluded.thread_id`,
  );
  const tx = getDb().transaction(() => {
    for (const msg of messages) {
      if (stmt.run(msg.id, threadId, msg.role, JSON.stringify(msg.parts)).changes === 0) {
        warnCrossThreadMessage(msg.id, threadId);
      }
    }
    // Client syncs can rewrite history, so recompute the preview from the newest stored message.
    if (messages.length > 0) refreshThreadPreview(threadId);
  });
  tx();
  if (messages.length > 0) publishInboxChange(threadId);
}

// ─── Artifact operations (multi-file) ───

export type DbArtifact = {
  id: string;
  thread_id: string;
  path: string;
  title: string | null;
  content: string | null;
  content_type: string;
  render_mode: string | null;
  versions: string; // JSON
  skill_id: string | null;
  sort_order: number;
  is_primary: number;
  created_at: string;
  updated_at: string;
};

export function listArtifactsForThread(threadId: string): DbArtifact[] {
  return getDb()
    .prepare(
      "SELECT * FROM artifacts WHERE thread_id = ? ORDER BY sort_order, created_at",
    )
    .all(threadId) as DbArtifact[];
}

export function getArtifact(id: string): DbArtifact | null {
  return (
    (getDb()
      .prepare("SELECT * FROM artifacts WHERE id = ?")
      .get(id) as DbArtifact) || null
  );
}

export function getArtifactByPath(
  threadId: string,
  path: string,
): DbArtifact | null {
  return (
    (getDb()
      .prepare("SELECT * FROM artifacts WHERE thread_id = ? AND path = ?")
      .get(threadId, path) as DbArtifact) || null
  );
}

export function upsertArtifactByPath(
  threadId: string,
  path: string,
  data: {
    title: string;
    content: string;
    contentType?: string;
    renderMode?: string;
    versions?: unknown[];
    skillId?: string;
  },
): DbArtifact {
  const now = new Date().toISOString();
  const existing = getArtifactByPath(threadId, path);

  if (existing) {
    // Merge versions
    const existingVersions = JSON.parse(existing.versions || "[]");
    const newVersions = data.versions || existingVersions;
    getDb()
      .prepare(
        `UPDATE artifacts SET title = ?, content = ?, content_type = ?, render_mode = ?, versions = ?, updated_at = ?
         WHERE thread_id = ? AND path = ?`,
      )
      .run(
        data.title,
        data.content,
        data.contentType || existing.content_type,
        data.renderMode || null,
        JSON.stringify(newVersions),
        now,
        threadId,
        path,
      );
    return getArtifactByPath(threadId, path)!;
  } else {
    const id = createId();
    const versions = data.versions || [
      { content: data.content, createdAt: now, label: "v1", source: "agent" },
    ];
    // First artifact in a thread becomes primary
    const existingCount = (
      getDb()
        .prepare("SELECT COUNT(*) as c FROM artifacts WHERE thread_id = ?")
        .get(threadId) as { c: number }
    ).c;
    const isPrimary = existingCount === 0 ? 1 : 0;
    getDb()
      .prepare(
        `INSERT INTO artifacts (id, thread_id, path, title, content, content_type, render_mode, versions, skill_id, is_primary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        threadId,
        path,
        data.title,
        data.content,
        data.contentType || "markdown",
        data.renderMode || null,
        JSON.stringify(versions),
        data.skillId || null,
        isPrimary,
        now,
        now,
      );
    return getDb()
      .prepare("SELECT * FROM artifacts WHERE id = ?")
      .get(id) as DbArtifact;
  }
}

export function updateArtifactContent(
  id: string,
  content: string,
  versions: unknown[],
  renderMode?: string | null,
): void {
  getDb()
    .prepare(
      "UPDATE artifacts SET content = ?, versions = ?, render_mode = COALESCE(?, render_mode), updated_at = datetime('now') WHERE id = ?",
    )
    .run(content, JSON.stringify(versions), renderMode || null, id);
}

export function deleteArtifact(id: string): void {
  getDb().prepare("DELETE FROM artifacts WHERE id = ?").run(id);
}

// ─── Published artifact operations ───

export type PublishedVisibility = "public" | "private";

export type DbPublishedArtifact = {
  short_code: string;
  source_artifact_id: string | null;
  source_thread_id: string | null;
  title: string;
  root_path: string;
  file_count: number;
  total_bytes: number;
  visibility: PublishedVisibility;
  created_by: number;
  created_at: string;
  updated_at: string;
  view_count: number;
};

/** 8-char short code from a safe alphabet (no 0/o/1/l/i lookalikes). */
function generateShortCode(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += alphabet[randomInt(alphabet.length)];
  }
  return out;
}

export function getPublishedArtifact(
  shortCode: string,
): DbPublishedArtifact | null {
  return (
    (getDb()
      .prepare("SELECT * FROM published_artifacts WHERE short_code = ?")
      .get(shortCode) as DbPublishedArtifact) || null
  );
}

export function getPublishedArtifactBySource(
  sourceArtifactId: string,
): DbPublishedArtifact | null {
  return (
    (getDb()
      .prepare(
        "SELECT * FROM published_artifacts WHERE source_artifact_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(sourceArtifactId) as DbPublishedArtifact) || null
  );
}

export type PublishedListFilters = {
  q?: string;
  visibility?: PublishedVisibility | "all";
  limit?: number;
  offset?: number;
  scopeToPublic?: boolean; // when true, only public rows are returned
  createdBy?: number;
};

export function listPublishedArtifacts(
  filters: PublishedListFilters = {},
): DbPublishedArtifact[] {
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (filters.scopeToPublic) {
    where.push("visibility = 'public'");
  } else if (filters.visibility && filters.visibility !== "all") {
    where.push("visibility = ?");
    params.push(filters.visibility);
  }

  if (filters.q) {
    where.push("title LIKE ?");
    params.push(`%${filters.q}%`);
  }

  if (filters.createdBy != null) {
    where.push("created_by = ?");
    params.push(filters.createdBy);
  }

  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const offset = Math.max(filters.offset ?? 0, 0);

  const sql =
    "SELECT * FROM published_artifacts" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY updated_at DESC LIMIT ? OFFSET ?";
  params.push(limit, offset);

  return getDb()
    .prepare(sql)
    .all(...params) as DbPublishedArtifact[];
}

export function createPublishedArtifact(data: {
  title: string;
  rootPath?: string;
  fileCount?: number;
  totalBytes?: number;
  visibility?: PublishedVisibility;
  sourceArtifactId?: string | null;
  sourceThreadId?: string | null;
  createdBy: number;
}): DbPublishedArtifact {
  for (let attempt = 0; attempt < 6; attempt++) {
    const code = generateShortCode();
    try {
      getDb()
        .prepare(
          `INSERT INTO published_artifacts
            (short_code, source_artifact_id, source_thread_id, title,
             root_path, file_count, total_bytes, visibility, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          code,
          data.sourceArtifactId ?? null,
          data.sourceThreadId ?? null,
          data.title,
          data.rootPath || "index.html",
          data.fileCount ?? 0,
          data.totalBytes ?? 0,
          data.visibility || "private",
          data.createdBy,
        );
      return getPublishedArtifact(code)!;
    } catch (e) {
      // UNIQUE constraint on short_code — retry. Anything else bubbles up.
      if (!String((e as Error).message).includes("UNIQUE")) throw e;
    }
  }
  throw new Error("Failed to generate a unique short_code after 6 attempts");
}

export function updatePublishedArtifact(
  shortCode: string,
  patch: {
    title?: string;
    rootPath?: string;
    fileCount?: number;
    totalBytes?: number;
    visibility?: PublishedVisibility;
  },
): DbPublishedArtifact | null {
  const existing = getPublishedArtifact(shortCode);
  if (!existing) return null;

  getDb()
    .prepare(
      `UPDATE published_artifacts SET
        title = ?, root_path = ?, file_count = ?, total_bytes = ?,
        visibility = ?, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
       WHERE short_code = ?`,
    )
    .run(
      patch.title ?? existing.title,
      patch.rootPath ?? existing.root_path,
      patch.fileCount ?? existing.file_count,
      patch.totalBytes ?? existing.total_bytes,
      patch.visibility ?? existing.visibility,
      shortCode,
    );

  return getPublishedArtifact(shortCode);
}

export function deletePublishedArtifact(shortCode: string): void {
  getDb()
    .prepare("DELETE FROM published_artifacts WHERE short_code = ?")
    .run(shortCode);
}

export function incrementPublishedArtifactViewCount(shortCode: string): void {
  getDb()
    .prepare(
      "UPDATE published_artifacts SET view_count = view_count + 1 WHERE short_code = ?",
    )
    .run(shortCode);
}

// ─── Attachment operations ───

export type DbAttachment = {
  id: string;
  thread_id: string;
  filename: string;
  original_name: string;
  mime_type: string;
  size: number;
  storage_path: string;
  thumbnail_path: string | null;
  description: string | null;
  created_at: string;
  /** "quick" or "hq" for screen recordings; null for other files. */
  recording?: string | null;
  /** When the file itself is due to be removed (quick recordings); null keeps it. */
  expires_at?: string | null;
  /** When the file was removed; the row and any transcript stay. */
  media_removed_at?: string | null;
};

export function listAttachmentsForThread(threadId: string): DbAttachment[] {
  return getDb()
    .prepare(
      "SELECT * FROM attachments WHERE thread_id = ? ORDER BY created_at",
    )
    .all(threadId) as DbAttachment[];
}

export function getAttachment(id: string): DbAttachment | null {
  return (
    (getDb()
      .prepare("SELECT * FROM attachments WHERE id = ?")
      .get(id) as DbAttachment) || null
  );
}

export function insertAttachment(data: {
  id: string;
  threadId: string;
  filename: string;
  originalName: string;
  mimeType: string;
  size: number;
  storagePath: string;
  thumbnailPath?: string;
  description?: string;
  recording?: string;
  expiresAt?: string;
}): DbAttachment {
  getDb()
    .prepare(
      `INSERT INTO attachments (id, thread_id, filename, original_name, mime_type, size, storage_path, thumbnail_path, description, recording, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    )
    .run(
      data.id,
      data.threadId,
      data.filename,
      data.originalName,
      data.mimeType,
      data.size,
      data.storagePath,
      data.thumbnailPath || null,
      data.description || null,
      data.recording || null,
      data.expiresAt || null,
    );
  return getDb()
    .prepare("SELECT * FROM attachments WHERE id = ?")
    .get(data.id) as DbAttachment;
}

export function updateAttachmentDescription(
  id: string,
  description: string,
): void {
  getDb()
    .prepare("UPDATE attachments SET description = ? WHERE id = ?")
    .run(description, id);
}

export function updateAttachmentSize(id: string, size: number): void {
  getDb().prepare("UPDATE attachments SET size = ? WHERE id = ?").run(size, id);
}

/** Attachments whose file is due for removal (expires_at passed, not yet removed). */
export function listExpiredAttachments(nowIso: string, limit = 200): DbAttachment[] {
  return getDb()
    .prepare("SELECT * FROM attachments WHERE expires_at IS NOT NULL AND expires_at <= ? AND media_removed_at IS NULL ORDER BY expires_at LIMIT ?")
    .all(nowIso, limit) as DbAttachment[];
}

export function markAttachmentMediaRemoved(id: string): void {
  getDb().prepare("UPDATE attachments SET media_removed_at = ? WHERE id = ?").run(new Date().toISOString(), id);
}

export function deleteAttachment(id: string): DbAttachment | null {
  const att = getAttachment(id);
  if (att) getDb().prepare("DELETE FROM attachments WHERE id = ?").run(id);
  return att;
}

export function deleteAttachmentsForThread(threadId: string): DbAttachment[] {
  const atts = listAttachmentsForThread(threadId);
  getDb().prepare("DELETE FROM attachments WHERE thread_id = ?").run(threadId);
  return atts;
}

// ─── API Key operations ───

export type DbApiKey = {
  id: string;
  user_id: number;
  name: string;
  key_hash: string;
  key_prefix: string;
  scopes: string;
  last_used_at: string | null;
  created_at: string;
};

export function listApiKeysForUser(userId: number): DbApiKey[] {
  return getDb()
    .prepare("SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId) as DbApiKey[];
}

export function getApiKeyByHash(hash: string): (DbApiKey & { email: string; role: string; tool_profile: string; name: string; capabilities: string }) | null {
  return (getDb()
    .prepare(
      `SELECT api_keys.*, users.email, users.role, users.tool_profile, users.name, users.capabilities
       FROM api_keys JOIN users ON api_keys.user_id = users.id
       WHERE api_keys.key_hash = ?`
    )
    .get(hash) as (DbApiKey & { email: string; role: string; tool_profile: string; name: string; capabilities: string }) | undefined) || null;
}

export function insertApiKey(data: {
  id: string;
  userId: number;
  name: string;
  keyHash: string;
  keyPrefix: string;
  scopes?: string[];
}): DbApiKey {
  getDb()
    .prepare(
      `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, scopes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
    )
    .run(data.id, data.userId, data.name, data.keyHash, data.keyPrefix, JSON.stringify(data.scopes || []));
  return getDb().prepare("SELECT * FROM api_keys WHERE id = ?").get(data.id) as DbApiKey;
}

export function touchApiKeyUsage(id: string): void {
  getDb().prepare("UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?").run(id);
}

export function deleteApiKey(id: string, userId: number): boolean {
  const result = getDb().prepare("DELETE FROM api_keys WHERE id = ? AND user_id = ?").run(id, userId);
  return result.changes > 0;
}

// ─── User context operations ───

export type DbUserContext = {
  user_id: number;
  section_id: string;
  file_id: string;
  selected: number;
  load_policy: string | null;
};

export function getUserContextPrefs(userId: number): DbUserContext[] {
  return getDb()
    .prepare("SELECT * FROM user_context WHERE user_id = ?")
    .all(userId) as DbUserContext[];
}

export function setUserContextSelected(userId: number, sectionId: string, fileId: string): void {
  // For select-one: deselect all in section, then select this one
  getDb().prepare("UPDATE user_context SET selected = 0 WHERE user_id = ? AND section_id = ?").run(userId, sectionId);
  getDb().prepare(
    `INSERT INTO user_context (user_id, section_id, file_id, selected) VALUES (?, ?, ?, 1)
     ON CONFLICT(user_id, section_id, file_id) DO UPDATE SET selected = 1`
  ).run(userId, sectionId, fileId);
}

// ─── Skill usage tracking ───

export function incrementSkillUsage(userId: number, skillId: string, combo?: { agentId?: string | null; workspaceId?: string | null }): void {
  const now = new Date().toISOString();
  const agentId = combo?.agentId ?? null;
  const workspaceId = combo?.workspaceId ?? null;
  const result = getDb().prepare(
    `UPDATE skill_usage
        SET count = count + 1, last_used_at = ?
      WHERE user_id = ?
        AND skill_id = ?
        AND agent_id IS ?
        AND workspace_id IS ?`,
  ).run(now, userId, skillId, agentId, workspaceId);
  if (result.changes > 0) return;
  getDb().prepare(
    `INSERT INTO skill_usage (user_id, skill_id, agent_id, workspace_id, count, last_used_at)
     VALUES (?, ?, ?, ?, 1, ?)`,
  ).run(userId, skillId, agentId, workspaceId, now);
}

export function getTopSkills(
  userId: number,
  limit = 3,
  combo?: { agentId?: string | null; workspaceId?: string | null },
): Array<{ skillId: string; count: number; lastUsedAt: string }> {
  const vals: unknown[] = [userId];
  let where = "WHERE user_id = ?";
  if (combo) {
    where += " AND agent_id IS ?";
    vals.push(combo.agentId ?? null);
    where += " AND workspace_id IS ?";
    vals.push(combo.workspaceId ?? null);
  }
  vals.push(limit);
  return getDb()
    .prepare(
      `SELECT skill_id, count, last_used_at FROM skill_usage
       ${where} ORDER BY count DESC, last_used_at DESC LIMIT ?`,
    )
    .all(...vals)
    .map((row: unknown) => {
      const r = row as { skill_id: string; count: number; last_used_at: string };
      return { skillId: r.skill_id, count: r.count, lastUsedAt: r.last_used_at };
    });
}

export type ScheduleKind = "cron" | "interval";
export type JobRunStatus =
  | "queued"
  | "running"
  | "ok"
  | "partial"
  | "error"
  | "timed_out"
  | "orphaned"
  | "skipped_overlap"
  | "skipped_misfire"
  | "skipped_disabled";

export type DbScheduledJob = {
  id: number;
  name: string;
  job_type: string;
  schedule_kind: ScheduleKind;
  schedule_expr: string | null;
  interval_seconds: number | null;
  anchor_at: string | null;
  timezone: string | null;
  config: string;
  version: number;
  enabled: number;
  paused_note: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_success_at: string | null;
  last_status: JobRunStatus | null;
  consecutive_failures: number;
  ai_description: string | null;
  ai_description_hash: string | null;
  ai_described_at: string | null;
  ai_description_model: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
};

export type DbJobRun = {
  id: number;
  job_id: number;
  job_name: string;
  job_type: string;
  job_version: number | null;
  config_snapshot: string | null;
  trigger: "schedule" | "manual";
  requested_by: string | null;
  scheduled_for: string | null;
  status: JobRunStatus;
  runner_id: string | null;
  heartbeat_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  summary: string | null;
  error: string | null;
  created_at: string;
};

export function getScheduledJob(
  id: number,
  includeArchived = false,
): DbScheduledJob | null {
  const archived = includeArchived ? "" : "AND archived_at IS NULL";
  return (
    (getDb()
      .prepare(`SELECT * FROM scheduled_jobs WHERE id = ? ${archived}`)
      .get(id) as DbScheduledJob | undefined) ?? null
  );
}

export function listScheduledJobs(): DbScheduledJob[] {
  return getDb()
    .prepare(
      "SELECT * FROM scheduled_jobs WHERE archived_at IS NULL ORDER BY name, id",
    )
    .all() as DbScheduledJob[];
}

export function listJobRuns(jobId: number, limit = 50, before?: number): DbJobRun[] {
  return getDb()
    .prepare(
      `SELECT * FROM job_runs
       WHERE job_id = ? AND (? IS NULL OR id < ?)
       ORDER BY id DESC LIMIT ?`,
    )
    .all(jobId, before ?? null, before ?? null, limit) as DbJobRun[];
}

export function listRecentJobRuns(limit = 40): DbJobRun[] {
  return getDb()
    .prepare("SELECT * FROM job_runs ORDER BY id DESC LIMIT ?")
    .all(limit) as DbJobRun[];
}

export function setJobAiDescription(
  id: number,
  data: { description: string; hash: string; model: string },
): void {
  getDb()
    .prepare(
      `UPDATE scheduled_jobs SET
         ai_description = ?, ai_description_hash = ?,
         ai_described_at = ?, ai_description_model = ?
       WHERE id = ?`,
    )
    .run(
      data.description,
      data.hash,
      new Date().toISOString(),
      data.model,
      id,
    );
}
