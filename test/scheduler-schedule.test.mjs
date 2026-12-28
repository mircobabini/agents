import assert from "node:assert/strict";
import test from "node:test";
import {
  estimatePeriodMs,
  humanSchedule,
  latestDueSlot,
  nextFire,
  nextFires,
  validateSchedule,
} from "../lib/scheduler/schedule.ts";

const HOUR = 3_600_000;
const at = (iso) => new Date(iso);

const cronJob = (expr, timezone = "UTC") => ({
  schedule_kind: "cron",
  schedule_expr: expr,
  interval_seconds: null,
  anchor_at: null,
  timezone,
});

const intervalJob = (seconds, anchor = null) => ({
  schedule_kind: "interval",
  schedule_expr: null,
  interval_seconds: seconds,
  anchor_at: anchor,
  timezone: null,
});

// ── validateSchedule ──

test("validateSchedule accepts five-field cron and positive integer intervals", () => {
  assert.doesNotThrow(() => validateSchedule("cron", "*/15 * * * *", null, "UTC"));
  assert.doesNotThrow(() => validateSchedule("interval", null, 60));
});

test("validateSchedule rejects missing, wrong-length, and malformed cron expressions", () => {
  assert.throws(() => validateSchedule("cron", "   "), /schedule_expr is required/);
  assert.throws(() => validateSchedule("cron", null), /schedule_expr is required/);
  assert.throws(() => validateSchedule("cron", "0 0 9 * * *", null, "UTC"), /5 fields/);
  assert.throws(() => validateSchedule("cron", "0 9 * *", null, "UTC"), /5 fields/);
  assert.throws(() => validateSchedule("cron", "61 * * * *", null, "UTC"));
});

test("validateSchedule rejects non-positive or fractional intervals and unknown kinds", () => {
  for (const seconds of [0, -60, 1.5, null, undefined, Number.NaN]) {
    assert.throws(() => validateSchedule("interval", null, seconds), /positive integer/, String(seconds));
  }
  assert.throws(() => validateSchedule("daily", "0 9 * * *"), /cron or interval/);
});

// ── nextFire ──

test("nextFire returns the next cron slot strictly after the given time", () => {
  const job = cronJob("0 9 * * *");
  assert.equal(nextFire(job, at("2026-01-01T08:59:59Z")).toISOString(), "2026-01-01T09:00:00.000Z");
  assert.equal(nextFire(job, at("2026-01-01T09:00:00Z")).toISOString(), "2026-01-02T09:00:00.000Z");
});

test("nextFire evaluates cron in the job timezone across DST", () => {
  const job = cronJob("0 9 * * *", "America/New_York");
  assert.equal(nextFire(job, at("2026-01-15T00:00:00Z")).toISOString(), "2026-01-15T14:00:00.000Z");
  assert.equal(nextFire(job, at("2026-07-15T00:00:00Z")).toISOString(), "2026-07-15T13:00:00.000Z");
});

test("nextFire steps intervals on the anchor grid, strictly after the given time", () => {
  const job = intervalJob(3600, "2026-01-01T00:00:00Z");
  assert.equal(nextFire(job, at("2026-01-01T00:30:00Z")).toISOString(), "2026-01-01T01:00:00.000Z");
  assert.equal(nextFire(job, at("2026-01-01T01:00:00Z")).toISOString(), "2026-01-01T02:00:00.000Z");
});

test("nextFire returns the anchor itself when asked before the anchor", () => {
  const job = intervalJob(3600, "2026-01-01T12:00:00Z");
  assert.equal(nextFire(job, at("2026-01-01T09:30:00Z")).toISOString(), "2026-01-01T12:00:00.000Z");
  assert.equal(nextFire(job, at("2026-01-01T11:30:00Z")).toISOString(), "2026-01-01T12:00:00.000Z");
});

test("nextFire without an anchor fires one period after the given time", () => {
  assert.equal(nextFire(intervalJob(90), at("2026-01-01T00:00:00Z")).toISOString(), "2026-01-01T00:01:30.000Z");
});

test("nextFire throws on an invalid anchor or non-positive interval", () => {
  assert.throws(() => nextFire(intervalJob(60, "not a date")), /Invalid interval schedule/);
  assert.throws(() => nextFire(intervalJob(0, "2026-01-01T00:00:00Z")), /Invalid interval schedule/);
});

// ── nextFires ──

test("nextFires lists consecutive slots and handles a zero count", () => {
  assert.deepEqual(nextFires(cronJob("*/20 * * * *"), 3, at("2026-01-01T00:05:00Z")), [
    "2026-01-01T00:20:00.000Z",
    "2026-01-01T00:40:00.000Z",
    "2026-01-01T01:00:00.000Z",
  ]);
  assert.deepEqual(nextFires(intervalJob(60), 0, at("2026-01-01T00:00:00Z")), []);
});

// ── latestDueSlot ──

test("latestDueSlot fires the stored slot alone when the next slot is still in the future", () => {
  const stored = at("2026-01-01T01:00:00Z");
  const r = latestDueSlot(intervalJob(3600, "2026-01-01T00:00:00Z"), stored, at("2026-01-01T01:10:00Z"));
  assert.equal(r.multiple, false);
  assert.equal(r.fireSlot, stored);
  assert.equal(r.nextFuture.toISOString(), "2026-01-01T02:00:00.000Z");
});

test("latestDueSlot collapses missed interval runs into the latest due slot", () => {
  const r = latestDueSlot(
    intervalJob(3600, "2026-01-01T00:00:00Z"),
    at("2026-01-01T00:00:00Z"),
    at("2026-01-01T03:30:00Z"),
  );
  assert.equal(r.multiple, true);
  assert.equal(r.fireSlot.toISOString(), "2026-01-01T03:00:00.000Z");
  assert.equal(r.nextFuture.toISOString(), "2026-01-01T04:00:00.000Z");
});

test("latestDueSlot treats a following slot equal to now as missed", () => {
  const r = latestDueSlot(
    intervalJob(3600, "2026-01-01T00:00:00Z"),
    at("2026-01-01T00:00:00Z"),
    at("2026-01-01T01:00:00Z"),
  );
  assert.equal(r.multiple, true);
  assert.equal(r.fireSlot.toISOString(), "2026-01-01T01:00:00.000Z");
  assert.equal(r.nextFuture.toISOString(), "2026-01-01T02:00:00.000Z");
});

test("latestDueSlot collapses missed cron runs into the latest past slot", () => {
  const job = cronJob("0 * * * *");
  const r = latestDueSlot(job, at("2026-01-01T00:00:00Z"), at("2026-01-01T03:30:00Z"));
  assert.equal(r.multiple, true);
  assert.equal(r.fireSlot.toISOString(), "2026-01-01T03:00:00.000Z");
  assert.equal(r.nextFuture.toISOString(), "2026-01-01T04:00:00.000Z");

  const exact = latestDueSlot(job, at("2026-01-01T00:00:00Z"), at("2026-01-01T03:00:00Z"));
  assert.equal(exact.fireSlot.toISOString(), "2026-01-01T03:00:00.000Z");
  assert.equal(exact.nextFuture.toISOString(), "2026-01-01T04:00:00.000Z");
});

// ── estimatePeriodMs ──

test("estimatePeriodMs measures interval and cron periods", () => {
  assert.equal(estimatePeriodMs(intervalJob(900)), 900_000);
  assert.equal(estimatePeriodMs(cronJob("15 * * * *"), at("2026-01-01T00:00:00Z")), HOUR);
  assert.equal(estimatePeriodMs(cronJob("0 6 * * *"), at("2026-01-01T00:00:00Z")), 24 * HOUR);
});

// ── humanSchedule ──

test("humanSchedule names intervals in the largest whole unit", () => {
  assert.equal(humanSchedule(intervalJob(172_800)), "Every 2d");
  assert.equal(humanSchedule(intervalJob(7200)), "Every 2h");
  assert.equal(humanSchedule(intervalJob(120)), "Every 2m");
  assert.equal(humanSchedule(intervalJob(90)), "Every 90s");
});

test("humanSchedule describes hourly cron and falls back to the raw expression", () => {
  assert.equal(humanSchedule(cronJob("5 * * * *")), "Every hour at :05 (UTC)");
  assert.equal(humanSchedule(cronJob("30 * * * *", null)), "Every hour at :30 (server time)");
  assert.equal(humanSchedule(cronJob("0 9 * * 1-5")), "0 9 * * 1-5 (UTC)");
});
