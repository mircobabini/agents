/**
 * Message search tools.
 *
 * Read a SQLite message-history DB (messages + messages_fts) at
 * appConfig.paths.messageSearchDb. Point it at a pre-filtered export
 * (plugins/gateway/scripts/export-shared-messages.mjs) so private
 * conversations never reach the web app. Unset = no message tools.
 */
import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import { tool } from "ai";
import { z } from "zod";
import { appConfig } from "@/config/app";

type MessageRow = {
  platform: string;
  channel_name: string | null;
  thread_id: string | null;
  user_name: string | null;
  role: string;
  content: string;
  timestamp: string;
};

const MAX_CONTENT_CHARS = 1500;

/** Turn free text into an FTS5 query of quoted terms (all must match). */
export function toFtsQuery(query: string): string {
  const terms = query
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter(Boolean);
  return terms.map((t) => `"${t}"`).join(" ");
}

export function formatMessageRow(row: MessageRow): string {
  const content =
    row.content.length > MAX_CONTENT_CHARS
      ? `${row.content.slice(0, MAX_CONTENT_CHARS)}…`
      : row.content;
  const where = `${row.platform}/#${row.channel_name || "unknown"}`;
  const thread = row.thread_id ? ` (thread:${row.thread_id})` : "";
  return `[${row.timestamp}] ${where}${thread} ${row.user_name || row.role}: ${content}`;
}

function openDb(dbPath: string): Database.Database | null {
  if (!existsSync(dbPath)) return null;
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

export function searchMessageDb(
  dbPath: string,
  opts: { query: string; platform?: string; limit: number },
): MessageRow[] | null {
  const db = openDb(dbPath);
  if (!db) return null;
  try {
    const fts = toFtsQuery(opts.query);
    if (!fts) return [];
    let sql = `
      SELECT m.platform, m.channel_name, m.thread_id, m.user_name, m.role, m.content, m.timestamp
      FROM messages_fts f JOIN messages m ON m.id = f.rowid
      WHERE messages_fts MATCH ?`;
    const params: (string | number)[] = [fts];
    if (opts.platform) {
      sql += " AND m.platform = ?";
      params.push(opts.platform);
    }
    sql += " ORDER BY m.timestamp DESC LIMIT ?";
    params.push(opts.limit);
    return db.prepare(sql).all(...params) as MessageRow[];
  } catch (err) {
    console.warn("[messages] searchMessageDb failed:", err instanceof Error ? err.message : String(err));
    return null;
  } finally {
    db.close();
  }
}

export function recentMessageDb(
  dbPath: string,
  opts: { hours: number; limit: number },
): MessageRow[] | null {
  const db = openDb(dbPath);
  if (!db) return null;
  try {
    return db
      .prepare(
        `SELECT platform, channel_name, thread_id, user_name, role, content, timestamp
         FROM messages WHERE timestamp > datetime('now', ?)
         ORDER BY timestamp DESC LIMIT ?`,
      )
      .all(`-${opts.hours} hours`, opts.limit) as MessageRow[];
  } catch (err) {
    console.warn("[messages] recentMessageDb failed:", err instanceof Error ? err.message : String(err));
    return null;
  } finally {
    db.close();
  }
}

const UNAVAILABLE = "Message history is unavailable right now.";

function clamp(n: number | undefined, fallback: number, max: number): number {
  const v = Math.floor(Number(n) || fallback);
  return Math.min(Math.max(v, 1), max);
}

export function createMessageTools(dbPath: string) {
  return {
    searchMessages: tool({
      description:
        "Search shared team channel history (Slack and similar) for past conversations. Excludes DMs and restricted channels.",
      inputSchema: z.object({
        query: z.string().describe("Words to search for; all must appear"),
        platform: z
          .enum(["slack", "discord", "all"])
          .optional()
          .default("all"),
        limit: z.number().optional().default(10),
      }),
      execute: async ({ query, platform, limit }) => {
        const rows = searchMessageDb(dbPath, {
          query,
          platform: platform && platform !== "all" ? platform : undefined,
          limit: clamp(limit, 10, 50),
        });
        if (!rows) return { results: UNAVAILABLE };
        return {
          results: rows.length ? rows.map(formatMessageRow).join("\n") : "No messages found.",
        };
      },
    }),

    getRecentMessages: tool({
      description:
        "Get recent messages across shared team channels. Good for catching up on what's been happening.",
      inputSchema: z.object({
        hours: z
          .number()
          .optional()
          .default(24)
          .describe("How many hours back to look"),
        limit: z
          .number()
          .optional()
          .default(20)
          .describe("Max messages"),
      }),
      execute: async ({ hours, limit }) => {
        const rows = recentMessageDb(dbPath, {
          hours: clamp(hours, 24, 24 * 30),
          limit: clamp(limit, 20, 50),
        });
        if (!rows) return { results: UNAVAILABLE };
        return {
          results: rows.length ? rows.map(formatMessageRow).join("\n") : "No recent messages found.",
        };
      },
    }),
  };
}

export const messageTools = appConfig.paths.messageSearchDb
  ? createMessageTools(appConfig.paths.messageSearchDb)
  : {};
