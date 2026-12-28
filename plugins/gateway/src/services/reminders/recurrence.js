import { CronExpressionParser } from "cron-parser";
import { isValidTimeZone } from "../../runtime/time-context.js";

export const DEFAULT_MIN_RECURRENCE_MINUTES = 60;

// How many upcoming occurrences validateRecurrence inspects for the minimum
// spacing check. Enough to catch "*/5 * * * *" style rules and uneven ones
// like "0,5 9 * * *" without walking a whole year.
const SPACING_SAMPLE = 12;

/** Collapse any whitespace (including newlines) to single spaces. */
export function normalizeRecurrence(recurrence) {
  return String(recurrence || "").trim().split(/\s+/).join(" ");
}

function assertRuleShape(recurrence, timeZone) {
  const expr = normalizeRecurrence(recurrence);
  if (expr.split(" ").length !== 5) {
    throw new Error(`recurrence must be a 5-field cron expression (minute hour day-of-month month day-of-week), got "${expr}"`);
  }
  if (!isValidTimeZone(timeZone)) {
    throw new Error(`Unknown timezone "${timeZone}". Use an IANA name such as Europe/Rome or America/New_York.`);
  }
  return expr;
}

function iterator(recurrence, timeZone, currentDate) {
  const expr = assertRuleShape(recurrence, timeZone);
  return CronExpressionParser.parse(expr, { currentDate, tz: timeZone });
}

/**
 * First occurrence strictly after `after`, as a Date. Evaluated in the
 * series' own timezone, so "09:30 every day" stays 09:30 local across DST.
 */
export function nextOccurrence({ recurrence, timeZone, after }) {
  return iterator(recurrence, timeZone, new Date(after)).next().toDate();
}

/** The next `count` occurrences strictly after `after`. */
export function upcomingOccurrences({ recurrence, timeZone, after, count }) {
  const it = iterator(recurrence, timeZone, new Date(after));
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(it.next().toDate());
  return out;
}

/**
 * Throws a readable error when the rule is malformed, the timezone unknown, or
 * two consecutive occurrences are closer than `minIntervalMinutes` (a reminder
 * firing every few minutes is a spam loop, not a reminder).
 */
export function validateRecurrence({ recurrence, timeZone, minIntervalMinutes = DEFAULT_MIN_RECURRENCE_MINUTES, now = new Date() }) {
  assertRuleShape(recurrence, timeZone);
  let dates;
  try {
    dates = upcomingOccurrences({ recurrence, timeZone, after: now, count: SPACING_SAMPLE });
  } catch (error) {
    throw new Error(`Invalid recurrence "${normalizeRecurrence(recurrence)}": ${error.message}`);
  }
  for (let i = 1; i < dates.length; i += 1) {
    const gapMinutes = (dates[i] - dates[i - 1]) / 60000;
    if (gapMinutes < minIntervalMinutes) {
      throw new Error(`recurrence "${normalizeRecurrence(recurrence)}" fires every ${Math.round(gapMinutes)} minutes; the minimum spacing is ${minIntervalMinutes} minutes.`);
    }
  }
}
