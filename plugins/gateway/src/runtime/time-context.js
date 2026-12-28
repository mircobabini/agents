const UTC = "UTC";

export function isValidTimeZone(value) {
  if (!value || typeof value !== "string") return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

function configuredTimeZone(config) {
  return config?.time?.default_timezone
    || config?.time?.defaultTimezone
    || config?.default_timezone
    || config?.defaultTimezone
    || null;
}

export function resolveTimeZone({ context = {}, config = {} } = {}) {
  const requester = context.timeZone || context.timezone || null;
  if (isValidTimeZone(requester)) {
    return { timeZone: requester, source: "requester" };
  }

  const configured = configuredTimeZone(config);
  if (isValidTimeZone(configured)) {
    return { timeZone: configured, source: "deployment-default" };
  }

  return { timeZone: UTC, source: "utc-fallback" };
}

function dateParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

function numericOffset(timeZoneName) {
  if (!timeZoneName || timeZoneName === "GMT" || timeZoneName === "GMT+00:00") return "Z";
  return timeZoneName.replace(/^GMT/, "");
}

export function getTemporalContext({ context = {}, config = {}, now = new Date() } = {}) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new TypeError("now must be a valid date");

  const { timeZone, source } = resolveTimeZone({ context, config });
  const parts = dateParts(date, timeZone);
  const offset = numericOffset(parts.timeZoneName);
  const localIso = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;

  return {
    timeZone,
    source,
    utcIso: date.toISOString(),
    localIso,
    display: `${parts.weekday}, ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} ${timeZone} (${parts.timeZoneName})`,
  };
}

export const CALENDAR_DAYS_BACK = 7;
export const CALENDAR_DAYS_AHEAD = 14;

// Weekdays from a week back to two weeks ahead, so a reader never has to compute one.
export function buildRecentCalendarLine({ context = {}, config = {}, now = new Date() } = {}) {
  const date = now instanceof Date ? now : new Date(now);
  const { timeZone } = resolveTimeZone({ context, config });
  const today = dateParts(date, timeZone);
  const days = [];
  for (let offset = -CALENDAR_DAYS_BACK; offset <= CALENDAR_DAYS_AHEAD; offset += 1) {
    // Noon UTC on the local calendar date keeps DST shifts from skipping a day.
    const day = new Date(Date.UTC(Number(today.year), Number(today.month) - 1, Number(today.day) + offset, 12));
    const parts = dateParts(day, UTC);
    days.push(`${parts.weekday} ${parts.year}-${parts.month}-${parts.day}${offset === 0 ? " (today)" : ""}`);
  }
  return `- Calendar (computed, authoritative): ${days.join("; ")}`;
}

export function buildTemporalContextBlock(args = {}) {
  const temporal = getTemporalContext(args);
  return `## Temporal Context
- Current time for this conversation: ${temporal.display}
- Local timestamp: ${temporal.localIso}
- UTC timestamp: ${temporal.utcIso}
- Timezone source: ${temporal.source}
- Interpret "today", "tomorrow", "yesterday", weekdays, and other relative dates in ${temporal.timeZone} unless the user explicitly specifies another timezone.
- When relative date words appear inside a historical message, ticket, action, email, or log, anchor them to that source record's timestamp first. Do not present an old "tomorrow" as tomorrow relative to the current conversation.
- Report the resolved date in absolute ISO format (YYYY-MM-DD). Do not add a weekday unless it is present in the source or has been deterministically calculated; an uncertain weekday is worse than omitting it.
- When another participant's timezone is known and relevant to scheduling, state or convert the time explicitly rather than silently assuming.`;
}
