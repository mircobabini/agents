import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const DAY_MS = 86_400_000;
const connections = new Map();

function openDb(dbPath) {
  if (!dbPath) throw new Error("history.db_path is required for webchat");
  if (connections.has(dbPath)) return connections.get(dbPath);
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS webchat_chats (
      id TEXT PRIMARY KEY,
      site TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      ended_reason TEXT,
      ember_room_id TEXT,
      ember_thread_id TEXT,
      ip TEXT,
      ip_key TEXT,
      user_id TEXT,
      visitor_json TEXT,
      search_id TEXT,
      seq INTEGER NOT NULL DEFAULT 0,
      answered_seq INTEGER NOT NULL DEFAULT 0,
      cap_notice INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_webchat_chats_status ON webchat_chats(status, last_active_at);
    CREATE INDEX IF NOT EXISTS idx_webchat_chats_ip ON webchat_chats(ip_key, created_at);
    CREATE INDEX IF NOT EXISTS idx_webchat_chats_thread ON webchat_chats(ember_thread_id);

    CREATE TABLE IF NOT EXISTS webchat_events (
      chat_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      author_type TEXT,
      author_name TEXT,
      avatar_url TEXT,
      text TEXT,
      status TEXT,
      client_msg_id TEXT,
      mirrored INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, seq)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_webchat_events_client_msg ON webchat_events(chat_id, client_msg_id) WHERE client_msg_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS webchat_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webchat_usage ON webchat_usage(kind, key, created_at);

    CREATE TABLE IF NOT EXISTS webchat_overrides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      messages_per_day INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webchat_overrides ON webchat_overrides(scope, key, expires_at);

    CREATE TABLE IF NOT EXISTS webchat_blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      reason TEXT,
      expires_at INTEGER,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      lifted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_webchat_blocks ON webchat_blocks(scope, key);

    CREATE TABLE IF NOT EXISTS webchat_ember_seen (
      message_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webchat_searches (
      id TEXT PRIMARY KEY,
      site TEXT NOT NULL,
      ip_key TEXT,
      user_id TEXT,
      query TEXT NOT NULL,
      results_json TEXT,
      result_count INTEGER NOT NULL DEFAULT 0,
      answer_status TEXT NOT NULL DEFAULT 'none',
      answer_json TEXT,
      chat_id TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  const eventColumns = new Set(db.prepare(`PRAGMA table_info(webchat_events)`).all().map((row) => row.name));
  if (!eventColumns.has("mirrored")) db.exec(`ALTER TABLE webchat_events ADD COLUMN mirrored INTEGER NOT NULL DEFAULT 0`);
  connections.set(dbPath, db);
  return db;
}

function parseJson(value, fallback = null) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function chatRow(row) {
  if (!row) return null;
  return { ...row, visitor: parseJson(row.visitor_json, {}) };
}

/** Chats, events, usage, overrides, blocks and searches for the webchat platform, in the history DB. */
export class WebchatStore {
  constructor({ dbPath, now = () => Date.now() }) {
    this.db = openDb(dbPath);
    this.now = now;
  }

  transaction(fn) {
    return this.db.transaction(fn)();
  }

  getChat(id) {
    return chatRow(this.db.prepare(`SELECT * FROM webchat_chats WHERE id = ?`).get(id));
  }

  createChat({ id, site, visitor, searchId = null, emberRoomId = null }) {
    const now = this.now();
    this.db.prepare(`
      INSERT INTO webchat_chats (id, site, status, ember_room_id, ip, ip_key, user_id, visitor_json, search_id, created_at, last_active_at)
      VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, site, emberRoomId, visitor.ip, visitor.ipKey, visitor.user?.id || null, JSON.stringify(visitor), searchId, now, now);
    return this.getChat(id);
  }

  updateChat(id, fields) {
    const columns = Object.keys(fields);
    if (!columns.length) return;
    this.db.prepare(`UPDATE webchat_chats SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...columns.map((c) => fields[c]), id);
  }

  /** Next sequence number for a chat (also used for transient typing events). */
  nextSeq(chatId) {
    return this.db.prepare(`UPDATE webchat_chats SET seq = seq + 1 WHERE id = ? RETURNING seq`).get(chatId).seq;
  }

  addEvent(chatId, { kind, authorType = null, authorName = null, avatarUrl = null, text = null, status = null, clientMsgId = null }) {
    // Only visitor and assistant lines are posted to Ember; everything else starts as mirrored.
    const mirrored = kind === "page" || (kind === "message" && (authorType === "visitor" || authorType === "assistant")) ? 0 : 1;
    return this.transaction(() => {
      const seq = this.nextSeq(chatId);
      const now = this.now();
      this.db.prepare(`
        INSERT INTO webchat_events (chat_id, seq, kind, author_type, author_name, avatar_url, text, status, client_msg_id, mirrored, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(chatId, seq, kind, authorType, authorName, avatarUrl, text, status, clientMsgId, mirrored, now);
      // Status changes and page moves aren't activity, so retention still counts from the last message.
      if (kind !== "status" && kind !== "page") this.db.prepare(`UPDATE webchat_chats SET last_active_at = ? WHERE id = ?`).run(now, chatId);
      return seq;
    });
  }

  findEventByClientMsgId(chatId, clientMsgId) {
    return this.db.prepare(`SELECT * FROM webchat_events WHERE chat_id = ? AND client_msg_id = ?`).get(chatId, clientMsgId) || null;
  }

  /** The newest page-change row and how many a chat has. */
  pageEvents(chatId) {
    const last = this.db.prepare(`SELECT * FROM webchat_events WHERE chat_id = ? AND kind = 'page' ORDER BY seq DESC LIMIT 1`).get(chatId) || null;
    const count = this.db.prepare(`SELECT COUNT(*) AS n FROM webchat_events WHERE chat_id = ? AND kind = 'page'`).get(chatId).n;
    return { last, count };
  }

  /** Events the client sees (page-change rows are internal to the staff thread). */
  listEvents(chatId, { after = 0, limit = 200 } = {}) {
    return this.db.prepare(`SELECT * FROM webchat_events WHERE chat_id = ? AND seq > ? AND kind != 'page' ORDER BY seq ASC LIMIT ?`).all(chatId, after, limit);
  }

  /** Message events of a chat (oldest first), for the turn's conversation. */
  listMessages(chatId, { limit = 40 } = {}) {
    return this.db.prepare(`
      SELECT * FROM (SELECT * FROM webchat_events WHERE chat_id = ? AND kind = 'message' ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC
    `).all(chatId, limit);
  }

  markMirrored(chatId, seq) {
    this.db.prepare(`UPDATE webchat_events SET mirrored = 1 WHERE chat_id = ? AND seq = ?`).run(chatId, seq);
  }

  /** Visitor and assistant lines of a chat not yet posted to Ember, oldest first. */
  listUnmirrored(chatId) {
    return this.db.prepare(`SELECT * FROM webchat_events WHERE chat_id = ? AND mirrored = 0 ORDER BY seq ASC`).all(chatId);
  }

  /** Ids of chats with lines from inside the window that never reached Ember. */
  listChatsWithUnmirrored(withinMs) {
    return this.db.prepare(`SELECT DISTINCT chat_id FROM webchat_events WHERE mirrored = 0 AND created_at > ?`).all(this.now() - withinMs).map((row) => row.chat_id);
  }

  getChatByThread(emberThreadId) {
    return chatRow(this.db.prepare(`SELECT * FROM webchat_chats WHERE ember_thread_id = ?`).get(String(emberThreadId)));
  }

  /** Open/staff chats active inside the window (restart recovery). */
  listActiveChats(activeWithinMs) {
    return this.db.prepare(`SELECT * FROM webchat_chats WHERE status IN ('open', 'staff') AND last_active_at > ? ORDER BY last_active_at ASC`).all(this.now() - activeWithinMs).map(chatRow);
  }

  /** Whether a chat has a visitor message after its answered watermark. */
  hasUnanswered(chatId, answeredSeq) {
    return Boolean(this.db.prepare(`SELECT 1 FROM webchat_events WHERE chat_id = ? AND kind = 'message' AND author_type = 'visitor' AND seq > ? LIMIT 1`).get(chatId, answeredSeq));
  }

  countChatVisitorMessages(chatId) {
    return this.db.prepare(`SELECT COUNT(*) AS n FROM webchat_events WHERE chat_id = ? AND kind = 'message' AND author_type = 'visitor'`).get(chatId).n;
  }

  recordUsage(kind, key) {
    this.db.prepare(`INSERT INTO webchat_usage (kind, key, created_at) VALUES (?, ?, ?)`).run(kind, key, this.now());
  }

  /** { count, oldest } of usage rows for kind/key inside the window. */
  usage(kind, key, windowMs) {
    const since = this.now() - windowMs;
    const row = this.db.prepare(`SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM webchat_usage WHERE kind = ? AND key = ? AND created_at > ?`).get(kind, key, since);
    return { count: row.n, oldest: row.oldest };
  }

  setOverride({ scope, key, messagesPerDay, hours, createdBy }) {
    const now = this.now();
    this.db.prepare(`INSERT INTO webchat_overrides (scope, key, messages_per_day, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(scope, key, messagesPerDay, now + hours * 3_600_000, createdBy || null, now);
  }

  /** The newest unexpired override for scope/key, or null. */
  getOverride(scope, key) {
    return this.db.prepare(`SELECT * FROM webchat_overrides WHERE scope = ? AND key = ? AND expires_at > ? ORDER BY id DESC LIMIT 1`).get(scope, key, this.now()) || null;
  }

  addBlock({ scope, key, hours = null, reason = null, createdBy = null }) {
    const now = this.now();
    this.db.prepare(`INSERT INTO webchat_blocks (scope, key, reason, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(scope, key, reason, hours ? now + hours * 3_600_000 : null, createdBy, now);
  }

  /** The newest active block for scope/key, or null. */
  getBlock(scope, key) {
    return this.db.prepare(`
      SELECT * FROM webchat_blocks WHERE scope = ? AND key = ? AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY id DESC LIMIT 1
    `).get(scope, key, this.now()) || null;
  }

  /** Lift every active block on scope/key; returns how many were lifted. */
  liftBlocks(scope, key) {
    return this.db.prepare(`UPDATE webchat_blocks SET lifted_at = ? WHERE scope = ? AND key = ? AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`).run(this.now(), scope, key, this.now()).changes;
  }

  /** Mark an Ember message handled; false when it already was. */
  markEmberSeen(messageId, chatId) {
    return this.db.prepare(`INSERT OR IGNORE INTO webchat_ember_seen (message_id, chat_id, created_at) VALUES (?, ?, ?)`).run(messageId, chatId, this.now()).changes > 0;
  }

  isEmberSeen(messageId) {
    return Boolean(this.db.prepare(`SELECT 1 FROM webchat_ember_seen WHERE message_id = ?`).get(messageId));
  }

  /** Chats staff can still act in, with an Ember thread, active inside the window. */
  listPollableChats({ activeWithinMs }) {
    return this.db.prepare(`
      SELECT * FROM webchat_chats WHERE status IN ('open', 'staff') AND ember_thread_id IS NOT NULL AND last_active_at > ? ORDER BY last_active_at DESC LIMIT 200
    `).all(this.now() - activeWithinMs).map(chatRow);
  }

  /** Open/staff chats idle longer than idleMs. */
  listIdleChats(idleMs) {
    return this.db.prepare(`SELECT * FROM webchat_chats WHERE status IN ('open', 'staff') AND last_active_at <= ?`).all(this.now() - idleMs).map(chatRow);
  }

  createSearch({ id, site, visitor, query, results }) {
    this.db.prepare(`
      INSERT INTO webchat_searches (id, site, ip_key, user_id, query, results_json, result_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, site, visitor.ipKey, visitor.user?.id || null, query, JSON.stringify(results), results.length, this.now());
  }

  getSearch(id) {
    const row = this.db.prepare(`SELECT * FROM webchat_searches WHERE id = ?`).get(id);
    if (!row) return null;
    return { ...row, results: parseJson(row.results_json, []), answer: parseJson(row.answer_json, null) };
  }

  setSearchAnswer(id, { status, answer = null }) {
    this.db.prepare(`UPDATE webchat_searches SET answer_status = ?, answer_json = ? WHERE id = ?`).run(status, answer ? JSON.stringify(answer) : null, id);
  }

  linkSearchToChat(searchId, chatId) {
    this.db.prepare(`UPDATE webchat_searches SET chat_id = COALESCE(chat_id, ?) WHERE id = ?`).run(chatId, searchId);
  }

  /** Delete usage older than a day, and chats/events/searches/seen rows past retention; returns the pruned chat ids. */
  prune({ retentionMs = 30 * DAY_MS } = {}) {
    const now = this.now();
    const cutoff = now - retentionMs;
    return this.transaction(() => {
      const pruned = this.db.prepare(`SELECT id FROM webchat_chats WHERE last_active_at <= ?`).all(cutoff).map((row) => row.id);
      this.db.prepare(`DELETE FROM webchat_usage WHERE created_at <= ?`).run(now - DAY_MS - 3_600_000);
      this.db.prepare(`DELETE FROM webchat_events WHERE chat_id IN (SELECT id FROM webchat_chats WHERE last_active_at <= ?)`).run(cutoff);
      this.db.prepare(`DELETE FROM webchat_chats WHERE last_active_at <= ?`).run(cutoff);
      this.db.prepare(`DELETE FROM webchat_searches WHERE created_at <= ?`).run(cutoff);
      this.db.prepare(`DELETE FROM webchat_ember_seen WHERE created_at <= ?`).run(cutoff);
      this.db.prepare(`DELETE FROM webchat_overrides WHERE expires_at <= ?`).run(cutoff);
      this.db.prepare(`DELETE FROM webchat_blocks WHERE (lifted_at IS NOT NULL AND lifted_at <= ?) OR (expires_at IS NOT NULL AND expires_at <= ?)`).run(cutoff, cutoff);
      return pruned;
    });
  }
}
