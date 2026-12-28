import Database from "better-sqlite3";
import { mkdirSync } from "fs";
import { dirname } from "path";

const stores = new Map();

function initDb(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      workspace TEXT,
      channel_id TEXT NOT NULL,
      thread_id TEXT,
      user_id TEXT NOT NULL,
      user_name TEXT,
      text TEXT NOT NULL,
      due_at TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      nudge_after_minutes INTEGER,
      nudge_at TEXT,
      nudge_count INTEGER DEFAULT 0,
      max_nudges INTEGER DEFAULT 1,
      fired_at TEXT,
      fired_message_ts TEXT,
      nudge_message_ts TEXT,
      acked_at TEXT,
      acked_via TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_reminders_active
      ON reminders(status) WHERE status IN ('pending', 'fired');
    CREATE INDEX IF NOT EXISTS idx_reminders_user
      ON reminders(platform, user_id, status);
  `);

  // Scheduled messages to someone else: platform/workspace/channel_id are the
  // delivery target, user_id stays the creator, owner_* / origin_* say where
  // the creator was (for list/cancel and the "sent" confirmation).
  const columns = new Set(db.prepare(`PRAGMA table_info(reminders)`).all().map((c) => c.name));
  for (const [name, type] of [
    ["delivery", "TEXT DEFAULT 'self'"],
    ["target_user_id", "TEXT"],
    ["target_label", "TEXT"],
    ["owner_platform", "TEXT"],
    ["owner_workspace", "TEXT"],
    ["origin_channel_id", "TEXT"],
    ["origin_thread_id", "TEXT"],
  ]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE reminders ADD COLUMN ${name} ${type}`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_reminders_owner ON reminders(owner_platform, user_id, status)`);

  // Recurring reminders (additive, so existing databases migrate in place).
  // A series is one row with `recurrence` set that stays 'pending' and moves
  // its due_at forward each time it fires; every fired occurrence is its own
  // row pointing back through `series_id`, so ack and nudges stay per
  // occurrence exactly like a one-shot reminder.
  for (const [name, type] of [["recurrence", "TEXT"], ["timezone", "TEXT"], ["until_at", "TEXT"], ["series_id", "INTEGER"]]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE reminders ADD COLUMN ${name} ${type}`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_reminders_series ON reminders(series_id) WHERE series_id IS NOT NULL`);

  return db;
}

function getDb(dbPath) {
  if (!dbPath) throw new Error("history.db_path is required for reminders");
  if (!stores.has(dbPath)) {
    stores.set(dbPath, initDb(dbPath));
  }
  return stores.get(dbPath);
}

export function createReminder({
  dbPath,
  platform,
  workspace,
  channelId,
  threadId,
  userId,
  userName,
  text,
  dueAt,
  nudgeAfterMinutes,
  maxNudges = 1,
  delivery = "self",
  targetUserId = null,
  targetLabel = null,
  ownerPlatform = null,
  ownerWorkspace = null,
  originChannelId = null,
  originThreadId = null,
  recurrence = null,
  timeZone = null,
  untilAt = null,
}) {
  const db = getDb(dbPath);
  const result = db.prepare(`
    INSERT INTO reminders (platform, workspace, channel_id, thread_id, user_id, user_name, text, due_at, nudge_after_minutes, max_nudges,
      delivery, target_user_id, target_label, owner_platform, owner_workspace, origin_channel_id, origin_thread_id,
      recurrence, timezone, until_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    platform,
    workspace || null,
    channelId,
    threadId || null,
    userId,
    userName || null,
    text,
    new Date(dueAt).toISOString(),
    nudgeAfterMinutes ?? null,
    maxNudges,
    delivery,
    targetUserId,
    targetLabel,
    ownerPlatform || platform,
    ownerWorkspace ?? workspace ?? null,
    originChannelId,
    originThreadId,
    recurrence || null,
    recurrence ? timeZone : null,
    recurrence && untilAt ? new Date(untilAt).toISOString() : null,
  );
  return db.prepare(`SELECT * FROM reminders WHERE id = ?`).get(result.lastInsertRowid);
}

export function listReminders({ dbPath, platform, userId, statuses = ["pending", "fired"], limit = 20 }) {
  try {
    const db = getDb(dbPath);
    const placeholders = statuses.map(() => "?").join(", ");
    return db.prepare(`
      SELECT * FROM reminders
      WHERE user_id = ? AND COALESCE(owner_platform, platform) = ? AND status IN (${placeholders})
      ORDER BY due_at ASC
      LIMIT ?
    `).all(userId, platform, ...statuses, limit);
  } catch {
    return [];
  }
}

export function getReminder({ dbPath, id }) {
  try {
    return getDb(dbPath).prepare(`SELECT * FROM reminders WHERE id = ?`).get(id);
  } catch {
    return null;
  }
}

/**
 * Cancel a pending/fired reminder. Only the owner's reminders are matched.
 * Cancelling a recurring series also cancels its fired-but-unacknowledged
 * occurrences, so no follow-up nudge outlives the series.
 */
export function cancelReminder({ dbPath, id, userId }) {
  try {
    const db = getDb(dbPath);
    return db.transaction(() => {
      const result = db.prepare(`
        UPDATE reminders SET status = 'cancelled'
        WHERE id = ? AND user_id = ? AND status IN ('pending', 'fired')
      `).run(id, userId);
      if (result.changes > 0) {
        db.prepare(`
          UPDATE reminders SET status = 'cancelled', nudge_at = NULL
          WHERE series_id = ? AND user_id = ? AND status = 'fired'
        `).run(id, userId);
      }
      return result.changes > 0;
    })();
  } catch {
    return false;
  }
}

/**
 * A recurring series fired: record the occurrence as its own 'fired' row
 * (owning ack and nudges), retire earlier occurrences that were never
 * acknowledged so they stop nudging, and move the series to its next due time,
 * or mark it 'completed' when `nextDueAt` is null (past `until_at`).
 *
 * Every series update is guarded by `status = 'pending'`: if the owner
 * cancelled while the message was being posted, the cancel wins and the
 * occurrence is recorded as cancelled, with no follow-up nudge.
 * Returns the occurrence row.
 */
export function recordSeriesOccurrence({ dbPath, series, messageTs, nudgeAt, nextDueAt, firedAt = new Date() }) {
  const db = getDb(dbPath);
  const firedIso = new Date(firedAt).toISOString();
  return db.transaction(() => {
    const advanced = nextDueAt
      ? db.prepare(`UPDATE reminders SET due_at = ?, fired_at = ? WHERE id = ? AND status = 'pending'`)
        .run(new Date(nextDueAt).toISOString(), firedIso, series.id)
      : db.prepare(`UPDATE reminders SET status = 'completed', fired_at = ? WHERE id = ? AND status = 'pending'`)
        .run(firedIso, series.id);
    const stillActive = advanced.changes > 0;
    db.prepare(`
      UPDATE reminders SET status = 'superseded', nudge_at = NULL
      WHERE series_id = ? AND status = 'fired'
    `).run(series.id);
    const result = db.prepare(`
      INSERT INTO reminders (platform, workspace, channel_id, thread_id, user_id, user_name, text, due_at,
        status, nudge_after_minutes, nudge_at, max_nudges, fired_at, fired_message_ts, series_id,
        owner_platform, owner_workspace)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      series.platform,
      series.workspace,
      series.channel_id,
      series.thread_id,
      series.user_id,
      series.user_name,
      series.text,
      series.due_at,
      stillActive ? "fired" : "cancelled",
      series.nudge_after_minutes,
      stillActive ? nudgeAt || null : null,
      series.max_nudges,
      firedIso,
      messageTs || null,
      series.id,
      series.owner_platform ?? series.platform,
      series.owner_workspace ?? series.workspace ?? null,
    );
    return db.prepare(`SELECT * FROM reminders WHERE id = ?`).get(result.lastInsertRowid);
  })();
}

/**
 * Move a pending series without recording an occurrence: to `nextDueAt`, or
 * to 'completed' when it is null. Used when a series ends without posting
 * (its `until` passed while the gateway was down) and as the fallback when
 * recording an occurrence failed after the message was already posted, so the
 * series cannot re-post on every poll. Returns true when the row changed.
 */
export function advanceSeries({ dbPath, id, nextDueAt }) {
  const db = getDb(dbPath);
  const result = nextDueAt
    ? db.prepare(`UPDATE reminders SET due_at = ? WHERE id = ? AND status = 'pending'`).run(new Date(nextDueAt).toISOString(), id)
    : db.prepare(`UPDATE reminders SET status = 'completed' WHERE id = ? AND status = 'pending'`).run(id);
  return result.changes > 0;
}

/**
 * All rows the scheduler may need to act on. Due-time comparison happens in
 * JS (the poller), not SQL — stored timestamps are ISO-8601 with 'T', which
 * doesn't compare cleanly against sqlite's space-separated datetime('now').
 */
export function getActiveReminders({ dbPath, limit = 200 }) {
  try {
    const db = getDb(dbPath);
    return db.prepare(`
      SELECT * FROM reminders
      WHERE status = 'pending' OR (status = 'fired' AND nudge_at IS NOT NULL)
      ORDER BY due_at ASC
      LIMIT ?
    `).all(limit);
  } catch {
    return [];
  }
}

export function markReminderFired({ dbPath, id, messageTs, nudgeAt }) {
  try {
    getDb(dbPath).prepare(`
      UPDATE reminders
      SET status = 'fired', fired_at = ?, fired_message_ts = ?, nudge_at = ?
      WHERE id = ?
    `).run(new Date().toISOString(), messageTs || null, nudgeAt || null, id);
  } catch (error) {
    console.error("[reminders] Failed to mark reminder fired:", error.message);
  }
}

export function markReminderNudged({ dbPath, id, messageTs, nudgeAt }) {
  try {
    getDb(dbPath).prepare(`
      UPDATE reminders
      SET nudge_count = nudge_count + 1, nudge_message_ts = ?, nudge_at = ?
      WHERE id = ?
    `).run(messageTs || null, nudgeAt || null, id);
  } catch (error) {
    console.error("[reminders] Failed to mark reminder nudged:", error.message);
  }
}

/**
 * Ack via emoji reaction on the fired (or nudge) message. Owner-only — someone
 * else's checkmark in a channel must not clear your reminder.
 * Returns the acked row or null.
 */
export function ackReminderByMessage({ dbPath, platform, messageTs, userId }) {
  if (!messageTs) return null;
  try {
    const db = getDb(dbPath);
    const row = db.prepare(`
      SELECT * FROM reminders
      WHERE platform = ? AND user_id = ? AND status = 'fired'
        AND (fired_message_ts = ? OR nudge_message_ts = ?)
    `).get(platform, userId, messageTs, messageTs);
    if (!row) return null;
    db.prepare(`
      UPDATE reminders SET status = 'acknowledged', acked_at = ?, acked_via = 'reaction'
      WHERE id = ?
    `).run(new Date().toISOString(), row.id);
    return row;
  } catch {
    return null;
  }
}

/**
 * Ack via reply: any message from the reminder's owner in the channel where a
 * fired reminder lives counts as engagement — cancel the pending nudge.
 * Returns the number of reminders acked.
 */
export function ackRemindersOnReply({ dbPath, platform, channelId, userId }) {
  if (!channelId || !userId) return 0;
  try {
    const db = getDb(dbPath);
    const result = db.prepare(`
      UPDATE reminders SET status = 'acknowledged', acked_at = ?, acked_via = 'reply'
      WHERE platform = ? AND channel_id = ? AND user_id = ? AND status = 'fired'
    `).run(new Date().toISOString(), platform, channelId, userId);
    return result.changes;
  } catch {
    return 0;
  }
}
