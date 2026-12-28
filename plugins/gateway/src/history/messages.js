import Database from "better-sqlite3";

let db = null;

function getDb(dbPath) {
  if (!db) {
    db = new Database(dbPath, { readonly: true });
  }
  return db;
}

// excludeThreadId leaves out the thread being answered, which the prompt shows on its own.
export function getChannelHistory({ dbPath, platform, workspace, channelId, limit = 10, excludeThreadId = null }) {
  if (!dbPath || !platform || !channelId) return [];
  try {
    const params = [platform, channelId];
    let sql = `
        SELECT user_name, role, content, timestamp
        FROM messages
        WHERE platform = ? AND channel_id = ?`;
    if (workspace) {
      sql += ` AND workspace = ?`;
      params.push(workspace);
    }
    if (excludeThreadId && excludeThreadId !== channelId) {
      sql += ` AND thread_id IS NOT ?`;
      params.push(excludeThreadId);
    }
    sql += `
        ORDER BY timestamp DESC
        LIMIT ?`;
    params.push(limit);
    const rows = getDb(dbPath).prepare(sql).all(...params);
    return rows.reverse();
  } catch {
    return [];
  }
}

export function getThreadHistory({ dbPath, platform, workspace, threadId, limit = 30 }) {
  if (!dbPath || !threadId) return [];
  try {
    const params = [threadId];
    // A thread's root is stored under its own id as the thread id (Slack thread_ts, Ember room:parent).
    let sql = `
        SELECT user_name, role, content, timestamp, (platform_message_id IS thread_id) AS thread_starter
        FROM messages
        WHERE thread_id = ?`;
    if (platform) {
      sql += ` AND platform = ?`;
      params.push(platform);
    }
    if (workspace) {
      sql += ` AND workspace = ?`;
      params.push(workspace);
    }
    sql += `
        ORDER BY timestamp DESC
        LIMIT ?`;
    params.push(limit);
    const rows = getDb(dbPath).prepare(sql).all(...params);
    return rows.reverse();
  } catch {
    return [];
  }
}

// One oversized message (e.g. a tool result mis-decoded as text and pasted
// back into a thread) has no ceiling before it's replayed into every future
// turn's prompt and can exhaust the model context window when a tool or
// a live thread. Cap each history item independently so a single bad message
// can't blow the whole request, while normal-sized messages pass through
// unchanged.
const MAX_HISTORY_ITEM_CHARS = 8000;

function capHistoryItemContent(content) {
  const text = String(content ?? "");
  if (text.length <= MAX_HISTORY_ITEM_CHARS) return text;
  return `${text.slice(0, MAX_HISTORY_ITEM_CHARS)}\n... (truncated, was ${text.length} chars)`;
}

// A stored time ("YYYY-MM-DD HH:MM:SS", UTC, no zone), an ISO string, a Date or epoch ms → epoch ms.
function timeMs(value) {
  if (value === null || value === undefined || value === "") return NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  const text = String(value);
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(text) ? `${text.replace(" ", "T")}Z` : text);
}

/** A message time as "2026-12-17 10:36 EST" in `timeZone`, or "" when unknown. */
export function formatMessageTime(value, timeZone = "UTC") {
  const ms = timeMs(value);
  if (!Number.isFinite(ms)) return "";
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
    }).formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${parts.timeZoneName}`;
  } catch {
    return "";
  }
}

/**
 * Whether history[index] is known to have opened the thread: platforms say so with `thread_starter`
 * (stored rows: platform_message_id = thread_id). Unflagged history is never guessed at, since a
 * window cut from a long thread starts mid-conversation.
 */
export function isThreadStarter(history, index) {
  return Boolean(history[index]?.thread_starter);
}

/** The "[Thread starter · time] [Name]" prefix a history line or replayed message carries. */
export function historyLabel(item, { timeZone = "UTC", threadStarter = false, includeName = true } = {}) {
  const time = formatMessageTime(item?.timestamp ?? item?.createdAt, timeZone);
  const lead = threadStarter ? `[Thread starter${time ? ` · ${time}` : ""}]` : (time ? `[${time}]` : "");
  const name = includeName ? `[${item?.user_name || item?.role}]` : "";
  return [lead, name].filter(Boolean).join(" ");
}

/** One labeled line per history item, for a prompt section. */
export function formatHistoryLines(history, { timeZone = "UTC", markFirstAsThreadStarter = false } = {}) {
  return (history || []).map((item, index) => {
    const label = historyLabel(item, { timeZone, threadStarter: markFirstAsThreadStarter && isThreadStarter(history, index) });
    return `${label} ${capHistoryItemContent(item.content)}`;
  });
}

export function formatHistory(history, title, { timeZone = "UTC", markFirstAsThreadStarter = false, intro = "" } = {}) {
  if (!history?.length) return "";
  return [`## ${title}`, intro, ...formatHistoryLines(history, { timeZone, markFirstAsThreadStarter })].filter(Boolean).join("\n");
}
