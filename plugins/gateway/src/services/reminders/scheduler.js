import {
  getActiveReminders,
  markReminderFired,
  markReminderNudged,
  recordSeriesOccurrence,
  advanceSeries,
} from "./store.js";
import { getMessenger } from "./messengers.js";
import { nextOccurrence } from "./recurrence.js";

const DEFAULT_POLL_INTERVAL_MS = 30000;
const DEFAULT_NUDGE_MINUTES = 120;
// A series' last occurrence may land right on `until` and be picked up by the
// next poll a few seconds later; only an occurrence delayed past `until` by
// more than this (gateway downtime) is dropped instead of posted.
const UNTIL_GRACE_MS = 15 * 60 * 1000;

export function isTargetedReminder(reminder) {
  return reminder?.delivery === "message";
}

export function buildFireText(reminder) {
  // A scheduled message to someone else is posted as written (DMs need no mention).
  if (isTargetedReminder(reminder)) {
    const isDm = reminder.target_user_id && (reminder.channel_id === reminder.target_user_id || /^D/.test(reminder.channel_id || ""));
    return reminder.target_user_id && !isDm ? `<@${reminder.target_user_id}> ${reminder.text}` : reminder.text;
  }
  return `⏰ <@${reminder.user_id}> ${reminder.text}\n_React ✅ or reply here to dismiss the follow-up._`;
}

export function buildNudgeText(reminder) {
  return `🔁 <@${reminder.user_id}> Still pending: ${reminder.text}\n_React ✅ to dismiss._`;
}

/**
 * Next due time of a recurring series after it fires at `now`, or null when
 * the series is over. Counting from `now` (not from the missed due_at) means a
 * gateway that was down across several occurrences posts one reminder, not a
 * burst of stale ones. A rule that no longer parses ends the series instead of
 * re-firing it on every poll.
 */
function nextSeriesDueAt(row, now, logger) {
  let next;
  try {
    next = nextOccurrence({ recurrence: row.recurrence, timeZone: row.timezone || "UTC", after: now });
  } catch (error) {
    logger.error?.(`[reminders] series #${row.id} has an unusable recurrence "${row.recurrence}": ${error.message}; completing it`);
    return null;
  }
  if (row.until_at && next > new Date(row.until_at)) return null;
  return next;
}

/**
 * One pass over active reminders: post anything due, post follow-up nudges for
 * fired-but-unacknowledged reminders past their nudge time. Text is fully
 * pre-rendered at creation — no model call happens here. A reminder whose
 * platform client isn't registered (platform down/restarting) is left
 * untouched and retried next poll.
 */
export async function processDueReminders({
  dbPath,
  config = {},
  resolveMessenger = getMessenger,
  logger = console,
  now = new Date(),
}) {
  const rows = getActiveReminders({ dbPath });
  let fired = 0;
  let nudged = 0;

  // Series firing in this pass. Their earlier occurrences get superseded when
  // they fire, so a stale nudge of those occurrences must not post first (an
  // occurrence keeps its series' old due_at and therefore sorts before it).
  const dueSeries = new Set(rows
    .filter((row) => row.status === "pending" && row.recurrence && new Date(row.due_at) <= now)
    .map((row) => row.id));

  for (const row of rows) {
    try {
      if (row.status === "pending" && new Date(row.due_at) <= now) {
        if (row.recurrence && row.until_at && now.getTime() > new Date(row.until_at).getTime() + UNTIL_GRACE_MS) {
          advanceSeries({ dbPath, id: row.id, nextDueAt: null });
          logger.log?.(`[reminders] series #${row.id} reached its end (${row.until_at}) while down; completed without posting`);
          continue;
        }
        const messenger = resolveMessenger(row.platform, row.workspace);
        if (!messenger) continue;
        const posted = await messenger.chat.postMessage({
          channel: row.channel_id,
          thread_ts: row.thread_id || undefined,
          text: buildFireText(row),
        });
        const nudgeMinutes = row.nudge_after_minutes ?? config.default_nudge_minutes ?? DEFAULT_NUDGE_MINUTES;
        const nudgeAt = !isTargetedReminder(row) && nudgeMinutes > 0 && row.max_nudges > 0
          ? new Date(now.getTime() + nudgeMinutes * 60 * 1000).toISOString()
          : null;
        if (row.recurrence) {
          const nextDueAt = nextSeriesDueAt(row, now, logger);
          let occurrence;
          try {
            occurrence = recordSeriesOccurrence({ dbPath, series: row, messageTs: posted?.ts || null, nudgeAt, nextDueAt, firedAt: now });
          } catch (error) {
            // Already posted: at least move the series on, or it re-posts on every poll.
            logger.error?.(`[reminders] series #${row.id} posted but recording the occurrence failed: ${error.message}`);
            try {
              advanceSeries({ dbPath, id: row.id, nextDueAt });
            } catch (advanceError) {
              logger.error?.(`[reminders] series #${row.id} could not be advanced either: ${advanceError.message}`);
            }
            fired += 1;
            continue;
          }
          fired += 1;
          logger.log?.(`[reminders] fired series #${row.id} as #${occurrence.id}, next ${nextDueAt ? nextDueAt.toISOString() : "none (series completed)"}`);
          continue;
        }
        markReminderFired({ dbPath, id: row.id, messageTs: posted?.ts || null, nudgeAt });
        fired += 1;
        logger.log?.(`[reminders] fired #${row.id} ${row.platform}/${row.workspace || "*"} channel=${row.channel_id} user=${row.user_id}${isTargetedReminder(row) ? " delivery=message" : ""}`);
        if (isTargetedReminder(row)) await confirmDelivery({ row, resolveMessenger, logger });
        continue;
      }

      if (row.status === "fired" && row.nudge_at && new Date(row.nudge_at) <= now) {
        if (row.series_id && dueSeries.has(row.series_id)) continue;
        const messenger = resolveMessenger(row.platform, row.workspace);
        if (!messenger) continue;
        const posted = await messenger.chat.postMessage({
          channel: row.channel_id,
          thread_ts: row.thread_id || undefined,
          text: buildNudgeText(row),
        });
        const nextCount = row.nudge_count + 1;
        const nudgeMinutes = row.nudge_after_minutes ?? config.default_nudge_minutes ?? DEFAULT_NUDGE_MINUTES;
        const nextNudgeAt = nextCount < row.max_nudges
          ? new Date(now.getTime() + nudgeMinutes * 60 * 1000).toISOString()
          : null;
        markReminderNudged({ dbPath, id: row.id, messageTs: posted?.ts || null, nudgeAt: nextNudgeAt });
        nudged += 1;
        logger.log?.(`[reminders] nudged #${row.id} (${nextCount}/${row.max_nudges}) ${row.platform}/${row.workspace || "*"} user=${row.user_id}`);
      }
    } catch (error) {
      logger.error?.(`[reminders] failed to process reminder #${row.id}: ${error.message}`);
    }
  }

  return { fired, nudged };
}

// Tell the creator, in the conversation they scheduled from, that it went out.
async function confirmDelivery({ row, resolveMessenger, logger }) {
  if (!row.origin_channel_id || !row.owner_platform) return;
  try {
    const origin = resolveMessenger(row.owner_platform, row.owner_workspace);
    if (!origin) return;
    await origin.chat.postMessage({
      channel: row.origin_channel_id,
      thread_ts: row.origin_thread_id || undefined,
      text: `✅ Sent your scheduled message (#${row.id}) — ${row.target_label || "delivered"}.`,
    });
  } catch (error) {
    logger.warn?.(`[reminders] delivery confirmation for #${row.id} failed: ${error.message}`);
  }
}

export class ReminderScheduler {
  constructor({ deployment, logger = console, resolveMessenger = getMessenger }) {
    this.deployment = deployment;
    this.logger = logger;
    this.resolveMessenger = resolveMessenger;
    this.isRunning = false;
    this.pollTimer = null;
  }

  get pollIntervalMs() {
    return this.deployment.reminders?.poll_interval_ms || DEFAULT_POLL_INTERVAL_MS;
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.logger.log?.(`[reminders] scheduler started (poll every ${Math.round(this.pollIntervalMs / 1000)}s)`);
    this.poll();
  }

  stop() {
    this.isRunning = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  async poll() {
    if (!this.isRunning) return;
    try {
      await processDueReminders({
        dbPath: this.deployment.history?.db_path,
        config: this.deployment.reminders || {},
        resolveMessenger: this.resolveMessenger,
        logger: this.logger,
      });
    } catch (error) {
      this.logger.error?.(`[reminders] poll error: ${error.message}`);
    }
    this.pollTimer = setTimeout(() => this.poll(), this.pollIntervalMs);
  }
}
