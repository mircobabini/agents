import { CronExpressionParser } from "cron-parser";
import type { DbScheduledJob, ScheduleKind } from "@/lib/db";

type Fields = Pick<
  DbScheduledJob,
  | "schedule_kind"
  | "schedule_expr"
  | "interval_seconds"
  | "anchor_at"
  | "timezone"
>;

function cron(expr: string, timezone: string | null, currentDate: Date) {
  if (expr.trim().split(/\s+/).length !== 5) {
    throw new Error("Cron expressions must have 5 fields");
  }
  const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  return CronExpressionParser.parse(expr, { currentDate, tz });
}

export function validateSchedule(
  kind: ScheduleKind,
  expr?: string | null,
  seconds?: number | null,
  timezone?: string | null,
) {
  if (kind === "cron") {
    if (!expr?.trim()) {
      throw new Error("schedule_expr is required for cron schedules");
    }
    cron(expr, timezone || null, new Date());
    return;
  }
  if (kind !== "interval") {
    throw new Error("schedule_kind must be cron or interval");
  }
  if (!Number.isInteger(seconds) || Number(seconds) <= 0) {
    throw new Error("interval_seconds must be a positive integer");
  }
}

export function nextFire(job: Fields, after = new Date()): Date {
  if (job.schedule_kind === "cron") {
    return cron(job.schedule_expr || "", job.timezone, after).next().toDate();
  }
  const period = Number(job.interval_seconds) * 1000;
  const anchor = new Date(job.anchor_at || after.toISOString()).getTime();
  if (!Number.isFinite(anchor) || period <= 0) {
    throw new Error("Invalid interval schedule");
  }
  const k = Math.floor((after.getTime() - anchor) / period) + 1;
  return new Date(anchor + Math.max(0, k) * period);
}

export function nextFires(
  job: Fields,
  count: number,
  after = new Date(),
): string[] {
  const out: string[] = [];
  let cursor = after;
  for (let i = 0; i < count; i++) {
    cursor = nextFire(job, cursor);
    out.push(cursor.toISOString());
  }
  return out;
}

export function latestDueSlot(job: Fields, stored: Date, now: Date) {
  const following = nextFire(job, stored);
  if (following > now) {
    return { multiple: false, fireSlot: stored, nextFuture: following };
  }
  if (job.schedule_kind === "interval") {
    const period = Number(job.interval_seconds) * 1000;
    const fireSlot = new Date(
      stored.getTime() +
        Math.floor((now.getTime() - stored.getTime()) / period) * period,
    );
    return {
      multiple: true,
      fireSlot,
      nextFuture: new Date(fireSlot.getTime() + period),
    };
  }
  return {
    multiple: true,
    fireSlot: cron(
      job.schedule_expr || "",
      job.timezone,
      new Date(now.getTime() + 1000),
    )
      .prev()
      .toDate(),
    nextFuture: cron(job.schedule_expr || "", job.timezone, now).next().toDate(),
  };
}

export function estimatePeriodMs(job: Fields, from = new Date()) {
  if (job.schedule_kind === "interval") {
    return Number(job.interval_seconds) * 1000;
  }
  const first = nextFire(job, from);
  return nextFire(job, first).getTime() - first.getTime();
}

export function humanSchedule(job: Fields): string {
  if (job.schedule_kind === "interval") {
    const seconds = Number(job.interval_seconds);
    if (seconds % 86400 === 0) return `Every ${seconds / 86400}d`;
    if (seconds % 3600 === 0) return `Every ${seconds / 3600}h`;
    if (seconds % 60 === 0) return `Every ${seconds / 60}m`;
    return `Every ${seconds}s`;
  }
  const fields = (job.schedule_expr || "").trim().split(/\s+/);
  const zone = job.timezone || "server time";
  if (
    fields.length === 5 &&
    fields[1] === "*" &&
    fields.slice(2).every((value) => value === "*")
  ) {
    return `Every hour at :${fields[0].padStart(2, "0")} (${zone})`;
  }
  return `${job.schedule_expr} (${zone})`;
}
