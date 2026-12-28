import Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";

const EVENT_RETENTION = 5000;
const PRUNE_EVERY = 250;

export function makeId(prefix) {
  return `${prefix}_${randomBytes(9).toString("base64url")}`;
}

function nowIso() {
  return new Date().toISOString();
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

/**
 * Thread/message/file/event persistence for the android channel. Separate from
 * the gateway history DB: this holds the app's view (seq-numbered messages,
 * in-place edits, unread counts, an SSE replay log). The client mirrors user
 * and assistant rows into the history DB so search_messages sees them.
 */
export class AndroidStore {
  constructor({ dbPath, filesDir }) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    mkdirSync(filesDir, { recursive: true });
    this.filesDir = filesDir;
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        unread INTEGER NOT NULL DEFAULT 0,
        next_seq INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        files TEXT,
        meta TEXT,
        client_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(thread_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_android_messages_client ON messages(thread_id, client_id) WHERE client_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        path TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT,
        name TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    // Threads gained a nullable meta JSON column after release.
    const threadColumns = new Set(this.db.prepare("PRAGMA table_info(threads)").all().map((column) => column.name));
    if (!threadColumns.has("meta")) this.db.exec("ALTER TABLE threads ADD COLUMN meta TEXT");
    this.eventsSincePrune = 0;
  }

  close() {
    try { this.db.close(); } catch {}
  }

  // --- threads ---

  createThread({ title = "" } = {}) {
    const id = makeId("t");
    const at = nowIso();
    this.db.prepare(`INSERT INTO threads (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`).run(id, String(title || "").slice(0, 200), at, at);
    return this.getThread(id);
  }

  getThread(id) {
    if (!id) return null;
    return this.db.prepare(`SELECT * FROM threads WHERE id = ?`).get(id) || null;
  }

  listThreads() {
    return this.db.prepare(`SELECT * FROM threads ORDER BY updated_at DESC, created_at DESC`).all();
  }

  latestThread() {
    return this.db.prepare(`SELECT * FROM threads ORDER BY updated_at DESC LIMIT 1`).get() || null;
  }

  updateThread(id, { title, read } = {}) {
    const thread = this.getThread(id);
    if (!thread) return null;
    if (typeof title === "string") this.db.prepare(`UPDATE threads SET title = ?, updated_at = ? WHERE id = ?`).run(title.slice(0, 200), nowIso(), id);
    if (read === true) this.db.prepare(`UPDATE threads SET unread = 0 WHERE id = ?`).run(id);
    return this.getThread(id);
  }

  threadMeta(id) {
    const row = this.db.prepare(`SELECT meta FROM threads WHERE id = ?`).get(id);
    return row ? parseJson(row.meta, null) : null;
  }

  // Shallow-merges patch keys into the thread's meta; a null value is kept as
  // null (e.g. meta.session = null after a detach). Does not touch updated_at.
  updateThreadMeta(id, patch = {}) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new TypeError("thread meta patch must be an object");
    const tx = this.db.transaction(() => {
      const row = this.db.prepare(`SELECT meta FROM threads WHERE id = ?`).get(id);
      if (!row) return null;
      const meta = { ...(parseJson(row.meta, null) || {}), ...patch };
      this.db.prepare(`UPDATE threads SET meta = ? WHERE id = ?`).run(JSON.stringify(meta), id);
      return meta;
    });
    return tx() ? this.getThread(id) : null;
  }

  deleteThread(id) {
    const files = this.db.prepare(`SELECT path FROM files WHERE thread_id = ?`).all(id);
    const tx = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM messages WHERE thread_id = ?`).run(id);
      this.db.prepare(`DELETE FROM files WHERE thread_id = ?`).run(id);
      return this.db.prepare(`DELETE FROM threads WHERE id = ?`).run(id).changes;
    });
    const changes = tx();
    for (const file of files) {
      try { rmSync(file.path, { force: true }); } catch {}
    }
    return changes > 0;
  }

  lastMessage(threadId) {
    return this.db.prepare(`SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 1`).get(threadId) || null;
  }

  // --- messages ---

  addMessage({ threadId, role, kind, text = "", files = [], meta = null, clientId = null, countUnread = role === "assistant" }) {
    const tx = this.db.transaction(() => {
      const thread = this.db.prepare(`SELECT next_seq FROM threads WHERE id = ?`).get(threadId);
      if (!thread) return null;
      const id = makeId("m");
      const at = nowIso();
      const seq = thread.next_seq;
      this.db.prepare(`
        INSERT INTO messages (id, thread_id, seq, role, kind, text, files, meta, client_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, threadId, seq, role, kind, String(text ?? ""), files?.length ? JSON.stringify(files) : null, meta ? JSON.stringify(meta) : null, clientId, at, at);
      this.db.prepare(`UPDATE threads SET next_seq = next_seq + 1, updated_at = ?, unread = unread + ? WHERE id = ?`).run(at, countUnread ? 1 : 0, threadId);
      return id;
    });
    const id = tx();
    return id ? this.getMessage(id) : null;
  }

  updateMessage(id, { text, files } = {}) {
    const existing = this.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id);
    if (!existing) return null;
    const at = nowIso();
    this.db.prepare(`UPDATE messages SET text = ?, files = ?, updated_at = ? WHERE id = ?`).run(
      typeof text === "string" ? text : existing.text,
      files ? (files.length ? JSON.stringify(files) : null) : existing.files,
      at,
      id,
    );
    this.db.prepare(`UPDATE threads SET updated_at = ? WHERE id = ?`).run(at, existing.thread_id);
    return this.getMessage(id);
  }

  deleteMessage(id) {
    const existing = this.getMessage(id);
    if (!existing) return null;
    this.db.prepare(`DELETE FROM messages WHERE id = ?`).run(id);
    return existing;
  }

  getMessage(id) {
    const row = this.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id);
    return row ? toMessage(row) : null;
  }

  findByClientId(threadId, clientId) {
    if (!clientId) return null;
    const row = this.db.prepare(`SELECT * FROM messages WHERE thread_id = ? AND client_id = ? LIMIT 1`).get(threadId, String(clientId));
    return row ? toMessage(row) : null;
  }

  listMessages(threadId, { after = 0, limit = 200 } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 200, 1000));
    return this.db.prepare(`SELECT * FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`)
      .all(threadId, Number(after) || 0, cap)
      .map(toMessage);
  }

  // Most recent `limit` messages before `beforeSeq`, oldest first.
  recentMessages(threadId, { beforeSeq = Number.MAX_SAFE_INTEGER, limit = 40 } = {}) {
    return this.db.prepare(`SELECT * FROM messages WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`)
      .all(threadId, beforeSeq, limit)
      .reverse()
      .map(toMessage);
  }

  // --- files ---

  addFile({ id, threadId, name, mime, filePath, size }) {
    this.db.prepare(`INSERT INTO files (id, thread_id, name, mime, path, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, threadId, name, mime, filePath, size || 0, nowIso());
    return { id, name, mime, url: `/chat/files/${id}` };
  }

  getFile(id) {
    return this.db.prepare(`SELECT * FROM files WHERE id = ?`).get(id) || null;
  }

  // Id + destination path for a new stored file; the id prefix keeps names unique.
  allocateFile(name, prefix = "f") {
    const id = makeId(prefix);
    const safe = String(name || "file").replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(0, 120) || "file";
    return { id, filePath: path.join(this.filesDir, `${id}__${safe}`) };
  }

  // --- events ---

  appendEvent(name, threadId, data) {
    const info = this.db.prepare(`INSERT INTO events (thread_id, name, data, created_at) VALUES (?, ?, ?, ?)`)
      .run(threadId || null, name, JSON.stringify(data ?? {}), nowIso());
    this.eventsSincePrune += 1;
    if (this.eventsSincePrune >= PRUNE_EVERY) {
      this.eventsSincePrune = 0;
      this.db.prepare(`DELETE FROM events WHERE id <= ?`).run(Number(info.lastInsertRowid) - EVENT_RETENTION);
    }
    return Number(info.lastInsertRowid);
  }

  eventsAfter(lastId, { threadId = null, limit = 1000 } = {}) {
    const rows = threadId
      ? this.db.prepare(`SELECT * FROM events WHERE id > ? AND thread_id = ? ORDER BY id ASC LIMIT ?`).all(lastId, threadId, limit)
      : this.db.prepare(`SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?`).all(lastId, limit);
    return rows.map((row) => ({ id: row.id, name: row.name, threadId: row.thread_id, data: parseJson(row.data, {}) }));
  }
}

export function toMessage(row) {
  const message = {
    id: row.id,
    seq: row.seq,
    thread_id: row.thread_id,
    role: row.role,
    kind: row.kind,
    text: row.text,
    files: parseJson(row.files, []),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  const meta = parseJson(row.meta, null);
  if (meta) message.meta = meta;
  return message;
}
