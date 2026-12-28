// Version history for disk-workspace files; pure over a better-sqlite3 handle so node:test can load it.
import type Database from "better-sqlite3";
import { posix } from "node:path";

export const WS_FILE_VERSION_MAX_PER_FILE = 50;
export const WS_FILE_VERSION_MAX_BYTES = 1024 * 1024;

export type WorkspaceFileVersionSource = "agent" | "user" | "external";

export type WorkspaceFileVersionMeta = {
  source: WorkspaceFileVersionSource;
  threadId?: string | null;
  messageId?: string | null;
  toolCallId?: string | null;
  createdAt?: string;
};

type VersionRow = {
  id: number;
  workspace_id: string;
  path: string;
  content: string;
  size: number;
  source: WorkspaceFileVersionSource;
  thread_id: string | null;
  message_id: string | null;
  tool_call_id: string | null;
  created_at: string;
};

export type WorkspaceFileVersion = {
  id: number;
  path: string;
  label: string;
  source: WorkspaceFileVersionSource;
  size: number;
  threadId: string | null;
  messageId: string | null;
  toolCallId: string | null;
  createdAt: string;
  content?: string;
};

export function ensureWorkspaceFileVersionsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_file_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      path TEXT NOT NULL,
      content TEXT NOT NULL,
      size INTEGER NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('agent', 'user', 'external')),
      thread_id TEXT,
      message_id TEXT,
      tool_call_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_file_versions_path
      ON workspace_file_versions(workspace_id, path, id);

    -- One row per workspace once its chat history has been mined for past writes.
    CREATE TABLE IF NOT EXISTS workspace_file_version_backfills (
      workspace_id TEXT PRIMARY KEY,
      versions_added INTEGER NOT NULL DEFAULT 0,
      done_at TEXT NOT NULL
    );
  `);
}

/** Canonical workspace-relative key: posix-normalized, no leading ./ or /. Null if it escapes. */
export function normalizeVersionPath(path: string): string | null {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) return null;
  const normalized = posix.normalize(path.replace(/\\/g, "/").replace(/^\/+/, "")).replace(/^(\.\/)+/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) return null;
  return normalized.replace(/\/+$/, "");
}

/** Text small enough to keep: under the byte cap and free of NUL bytes. */
export function isVersionableContent(content: string): boolean {
  return (
    typeof content === "string" &&
    Buffer.byteLength(content, "utf8") <= WS_FILE_VERSION_MAX_BYTES &&
    !content.includes("\0")
  );
}

/** Decode a file buffer for versioning, or null when it looks binary or is too large. */
export function versionableTextFromBuffer(buf: Buffer): string | null {
  if (buf.length > WS_FILE_VERSION_MAX_BYTES || buf.includes(0)) return null;
  return buf.toString("utf8");
}

function latestRow(db: Database.Database, workspaceId: string, path: string): VersionRow | undefined {
  return db
    .prepare(
      "SELECT * FROM workspace_file_versions WHERE workspace_id = ? AND path = ? ORDER BY id DESC LIMIT 1",
    )
    .get(workspaceId, path) as VersionRow | undefined;
}

function pruneVersions(db: Database.Database, workspaceId: string, path: string): void {
  db.prepare(
    `DELETE FROM workspace_file_versions
      WHERE workspace_id = ? AND path = ? AND id NOT IN (
        SELECT id FROM workspace_file_versions
         WHERE workspace_id = ? AND path = ?
         ORDER BY id DESC LIMIT ?
      )`,
  ).run(workspaceId, path, workspaceId, path, WS_FILE_VERSION_MAX_PER_FILE);
}

/** Record a snapshot unless it matches the latest version or isn't versionable. Returns the row id or null. */
export function recordWorkspaceFileVersion(
  db: Database.Database,
  workspaceId: string,
  rawPath: string,
  content: string,
  meta: WorkspaceFileVersionMeta,
): number | null {
  const path = normalizeVersionPath(rawPath);
  if (!path || !isVersionableContent(content)) return null;
  const createdAt = meta.createdAt || new Date().toISOString();
  const size = Buffer.byteLength(content, "utf8");
  const latest = latestRow(db, workspaceId, path);
  if (latest && latest.content === content) return null;
  const info = db
    .prepare(
      `INSERT INTO workspace_file_versions
        (workspace_id, path, content, size, source, thread_id, message_id, tool_call_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      workspaceId,
      path,
      content,
      size,
      meta.source,
      meta.threadId ?? null,
      meta.messageId ?? null,
      meta.toolCallId ?? null,
      createdAt,
    );
  pruneVersions(db, workspaceId, path);
  return Number(info.lastInsertRowid);
}

function labelVersions(rows: VersionRow[]): string[] {
  let agentCount = 0;
  return rows.map((row, i) => {
    if (row.source === "agent") return `v${++agentCount}`;
    if (row.source === "user") return "Your edit";
    return i === 0 ? "Original" : "Outside edit";
  });
}

function toVersion(row: VersionRow, label: string, withContent: boolean): WorkspaceFileVersion {
  return {
    id: row.id,
    path: row.path,
    label,
    source: row.source,
    size: row.size,
    threadId: row.thread_id,
    messageId: row.message_id,
    toolCallId: row.tool_call_id,
    createdAt: row.created_at,
    ...(withContent ? { content: row.content } : {}),
  };
}

/** Versions oldest → newest. Content is included only when asked for. */
export function listWorkspaceFileVersions(
  db: Database.Database,
  workspaceId: string,
  rawPath: string,
  opts: { withContent?: boolean } = {},
): WorkspaceFileVersion[] {
  const path = normalizeVersionPath(rawPath);
  if (!path) return [];
  const rows = db
    .prepare("SELECT * FROM workspace_file_versions WHERE workspace_id = ? AND path = ? ORDER BY id")
    .all(workspaceId, path) as VersionRow[];
  const labels = labelVersions(rows);
  return rows.map((row, i) => toVersion(row, labels[i], !!opts.withContent));
}

export function getWorkspaceFileVersion(
  db: Database.Database,
  workspaceId: string,
  rawPath: string,
  id: number,
): WorkspaceFileVersion | null {
  const versions = listWorkspaceFileVersions(db, workspaceId, rawPath, { withContent: true });
  return versions.find((v) => v.id === id) || null;
}

export function deleteWorkspaceFileVersions(db: Database.Database, workspaceId: string): void {
  db.prepare("DELETE FROM workspace_file_versions WHERE workspace_id = ?").run(workspaceId);
  db.prepare("DELETE FROM workspace_file_version_backfills WHERE workspace_id = ?").run(workspaceId);
}

const WRITE_ACTIONS = new Set(["file_write", "artifact_update", "file_patch", "artifact_patch"]);
const PERSIST_TRUNCATION_MARKER = /\n\[…[\d,]+ chars omitted when this tool payload was persisted\]\n/;

export type HistoricalFileWrite = { path: string; content: string; toolCallId: string | null };

/** Complete disk-workspace file writes in one persisted message (skips virtual, failed, no-op, clipped). */
export function extractFileWritesFromParts(parts: unknown): HistoricalFileWrite[] {
  if (!Array.isArray(parts)) return [];
  const writes: HistoricalFileWrite[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const record = part as Record<string, unknown>;
    if (typeof record.type !== "string" || !record.type.startsWith("tool-")) continue;
    const output = record.output as Record<string, unknown> | undefined;
    if (!output || typeof output !== "object" || Array.isArray(output)) continue;
    if (!WRITE_ACTIONS.has(output.action as string)) continue;
    if (output.error || output.artifactId || output.contentChanged === false) continue;
    if (typeof output.path !== "string" || typeof output.content !== "string") continue;
    if (typeof output.contentChars === "number" || PERSIST_TRUNCATION_MARKER.test(output.content)) continue;
    const path = normalizeVersionPath(output.path);
    if (!path) continue;
    writes.push({
      path,
      content: output.content,
      toolCallId: typeof record.toolCallId === "string" ? record.toolCallId : null,
    });
  }
  return writes;
}

const USER_EDIT_CONTEXT = /^\[Context: User edited workspace file "([^"]+)"\. Updated content below\]\n\n/;

/** User edits saved from the file editor, recovered from their injected context message. */
export function extractUserEditsFromParts(parts: unknown): HistoricalFileWrite[] {
  if (!Array.isArray(parts)) return [];
  const edits: HistoricalFileWrite[] = [];
  for (const part of parts) {
    const record = part as Record<string, unknown> | null;
    if (!record || record.type !== "text" || typeof record.text !== "string") continue;
    const match = USER_EDIT_CONTEXT.exec(record.text);
    const path = match ? normalizeVersionPath(match[1]) : null;
    if (!match || !path) continue;
    edits.push({ path, content: record.text.slice(match[0].length), toolCallId: null });
  }
  return edits;
}

function sqliteTimeToIso(value: string | null | undefined): string {
  if (!value) return new Date().toISOString();
  const iso = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  return Number.isNaN(Date.parse(iso)) ? new Date().toISOString() : new Date(iso).toISOString();
}

/** One-time per-workspace seed that replays file writes from its threads' chat history. */
export function backfillWorkspaceFileVersions(db: Database.Database, workspaceId: string): number {
  const done = db
    .prepare("SELECT 1 FROM workspace_file_version_backfills WHERE workspace_id = ?")
    .get(workspaceId);
  if (done) return 0;
  let added = 0;
  db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT m.id, m.thread_id, m.role, m.parts, m.created_at
           FROM messages m JOIN threads t ON t.id = m.thread_id
          WHERE t.workspace_id = ? AND m.role IN ('assistant', 'user')
          ORDER BY m.created_at, m.rowid`,
      )
      .all(workspaceId) as Array<{ id: string; thread_id: string; role: string; parts: string; created_at: string }>;
    for (const row of rows) {
      let parts: unknown;
      try {
        parts = JSON.parse(row.parts);
      } catch {
        continue;
      }
      const isUser = row.role === "user";
      const writes = isUser ? extractUserEditsFromParts(parts) : extractFileWritesFromParts(parts);
      for (const write of writes) {
        const id = recordWorkspaceFileVersion(db, workspaceId, write.path, write.content, {
          source: isUser ? "user" : "agent",
          threadId: row.thread_id,
          messageId: row.id,
          toolCallId: write.toolCallId,
          createdAt: sqliteTimeToIso(row.created_at),
        });
        if (id != null) added++;
      }
    }
    db.prepare(
      "INSERT OR REPLACE INTO workspace_file_version_backfills (workspace_id, versions_added, done_at) VALUES (?, ?, ?)",
    ).run(workspaceId, added, new Date().toISOString());
  })();
  return added;
}
