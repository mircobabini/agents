import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ackRemindersOnReply,
  ackReminderByMessage,
  cancelReminder,
  createReminder,
  getReminder,
  listReminders,
} from "../src/services/reminders/store.js";
import { processDueReminders } from "../src/services/reminders/scheduler.js";
import { normalizeRecurrence, nextOccurrence, validateRecurrence } from "../src/services/reminders/recurrence.js";
import { buildTools } from "../src/runtime/tools.js";
import { registerMessenger } from "../src/services/reminders/messengers.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const silentLogger = { log() {}, error() {} };

// Tool tests create series in the future relative to the real clock.
const FUTURE_YEAR = new Date().getUTCFullYear() + 2;

function tempDbPath() {
  return join(mkdtempSync(join(tmpdir(), "gateway-reminders-recurring-")), "messages.db");
}

function makeSeries(dbPath, overrides = {}) {
  return createReminder({
    dbPath,
    platform: "slack",
    workspace: "test",
    channelId: "C_TEST_001",
    threadId: null,
    userId: "U_TEST_001",
    userName: "Alex",
    text: "Check the monthly traffic report",
    dueAt: "2026-11-07T08:30:00.000Z",
    nudgeAfterMinutes: 120,
    recurrence: "30 9 7 * *",
    timeZone: "Europe/Rome",
    ...overrides,
  });
}

function fakeMessenger() {
  let n = 0;
  const posts = [];
  return {
    posts,
    chat: {
      async postMessage(args) {
        posts.push(args);
        n += 1;
        return { ts: `200.00${n}` };
      },
    },
  };
}

function seriesRows(dbPath, seriesId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(`SELECT * FROM reminders WHERE series_id = ? ORDER BY id`).all(seriesId);
  } finally {
    db.close();
  }
}

// create_reminder refuses a platform it cannot post back to.
registerMessenger("slack", "test", fakeMessenger());

function toolsFor(dbPath, { context = {}, reminders = {} } = {}) {
  return buildTools({
    context: { platform: "slack", workspace: "test", channelId: "C_TEST_001", userId: "U_TEST_001", userName: "Alex", timeZone: "Europe/Rome", ...context },
    profile: { can_use_tools: true },
    deployment: { deployment: { id: "test" }, history: { db_path: dbPath }, memory: {}, reminders },
    acl: { tools: { enabled: true, allow: ["*"] } },
    onToolEvent: async () => {},
  });
}

test("nextOccurrence keeps local wall-clock time across a DST change", () => {
  // Europe/Rome leaves summer time on 2026-10-25: 09:30 local is 07:30Z before, 08:30Z after.
  const before = nextOccurrence({ recurrence: "30 9 * * *", timeZone: "Europe/Rome", after: new Date("2026-10-24T00:00:00Z") });
  const after = nextOccurrence({ recurrence: "30 9 * * *", timeZone: "Europe/Rome", after: before });
  assert.equal(before.toISOString(), "2026-10-24T07:30:00.000Z");
  assert.equal(after.toISOString(), "2026-10-25T08:30:00.000Z");
});

test("validateRecurrence rejects malformed rules, unknown zones and spam-rate rules", () => {
  assert.throws(() => validateRecurrence({ recurrence: "0 9 * *", timeZone: "UTC" }), /5-field/);
  assert.throws(() => validateRecurrence({ recurrence: "0 9 * * *", timeZone: "Mars/Base" }), /Unknown timezone/);
  assert.throws(() => validateRecurrence({ recurrence: "61 9 * * *", timeZone: "UTC" }), /Invalid recurrence/);
  assert.throws(() => validateRecurrence({ recurrence: "*/5 * * * *", timeZone: "UTC" }), /minimum spacing is 60/);
  assert.throws(() => validateRecurrence({ recurrence: "0,5 9 * * *", timeZone: "UTC" }), /every 5 minutes/);
  assert.doesNotThrow(() => validateRecurrence({ recurrence: "*/5 * * * *", timeZone: "UTC", minIntervalMinutes: 5 }));
  assert.doesNotThrow(() => validateRecurrence({ recurrence: "0 9 * * 1-5", timeZone: "America/New_York" }));
});

test("a fired series posts once, records an occurrence and moves to the next date", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath);
  const messenger = fakeMessenger();
  const now = new Date("2026-11-07T08:30:10Z");

  const result = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now });
  assert.equal(result.fired, 1);
  assert.equal(messenger.posts.length, 1);
  assert.match(messenger.posts[0].text, /<@U_TEST_001> Check the monthly traffic report/);

  const after = getReminder({ dbPath, id: series.id });
  assert.equal(after.status, "pending");
  assert.equal(after.due_at, "2026-12-07T08:30:00.000Z");

  const [occurrence] = seriesRows(dbPath, series.id);
  assert.equal(occurrence.status, "fired");
  assert.equal(occurrence.recurrence, null);
  assert.equal(occurrence.due_at, "2026-11-07T08:30:00.000Z");
  assert.equal(occurrence.fired_message_ts, "200.001");
  assert.ok(occurrence.nudge_at);

  // Same poll window again: nothing new.
  const again = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now });
  assert.equal(again.fired + again.nudged, 0);
});

test("ack is per occurrence: the series keeps running", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath);
  const messenger = fakeMessenger();
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-11-07T08:31:00Z") });

  const acked = ackReminderByMessage({ dbPath, platform: "slack", messageTs: "200.001", userId: "U_TEST_001" });
  assert.equal(acked.series_id, series.id);
  assert.equal(getReminder({ dbPath, id: series.id }).status, "pending");

  // A reply in the channel never touches the series row itself.
  assert.equal(ackRemindersOnReply({ dbPath, platform: "slack", channelId: "C_TEST_001", userId: "U_TEST_001" }), 0);

  const next = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-12-07T08:31:00Z") });
  assert.equal(next.fired, 1);
  assert.equal(seriesRows(dbPath, series.id).length, 2);
});

test("an unacknowledged occurrence is superseded when the next one fires", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath, { recurrence: "0 9 * * *", timeZone: "UTC", dueAt: "2026-11-01T09:00:00.000Z", nudgeAfterMinutes: 1440 * 2 });
  const messenger = fakeMessenger();
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-11-01T09:00:30Z") });
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-11-02T09:00:30Z") });

  const [first, second] = seriesRows(dbPath, series.id);
  assert.equal(first.status, "superseded");
  assert.equal(first.nudge_at, null);
  assert.equal(second.status, "fired");
  assert.ok(second.nudge_at);
});

test("downtime across several occurrences posts one reminder, not a burst", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath, { recurrence: "0 9 * * *", timeZone: "UTC", dueAt: "2026-11-01T09:00:00.000Z" });
  const messenger = fakeMessenger();
  const now = new Date("2026-11-05T12:00:00Z");

  const first = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now });
  const second = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now });
  assert.equal(first.fired, 1);
  assert.equal(second.fired, 0);
  assert.equal(messenger.posts.length, 1);
  assert.equal(getReminder({ dbPath, id: series.id }).due_at, "2026-11-06T09:00:00.000Z");
});

test("a series completes after its last occurrence before until", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath, { untilAt: "2026-12-31T23:00:00Z" });
  const messenger = fakeMessenger();

  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-11-07T08:31:00Z") });
  assert.equal(getReminder({ dbPath, id: series.id }).status, "pending");
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-12-07T08:31:00Z") });
  assert.equal(getReminder({ dbPath, id: series.id }).status, "completed");

  const later = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2027-01-07T08:31:00Z") });
  assert.equal(later.fired, 0);
  assert.equal(seriesRows(dbPath, series.id).length, 2);
});

test("an unusable stored rule completes the series instead of firing on every poll", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath, { recurrence: "not a cron" });
  const messenger = fakeMessenger();
  const now = new Date("2026-11-07T08:31:00Z");
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now });
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now });
  assert.equal(messenger.posts.length, 1);
  assert.equal(getReminder({ dbPath, id: series.id }).status, "completed");
});

test("cancelling a series stops future occurrences and pending nudges", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath);
  const messenger = fakeMessenger();
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-11-07T08:31:00Z") });

  assert.equal(cancelReminder({ dbPath, id: series.id, userId: "U_OTHER" }), false);
  assert.equal(cancelReminder({ dbPath, id: series.id, userId: "U_TEST_001" }), true);
  assert.equal(getReminder({ dbPath, id: series.id }).status, "cancelled");
  assert.equal(seriesRows(dbPath, series.id)[0].status, "cancelled");

  const later = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2027-01-08T00:00:00Z") });
  assert.equal(later.fired + later.nudged, 0);
});

test("an existing reminders table gains the recurrence columns in place", () => {
  const dbPath = tempDbPath();
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, workspace TEXT, channel_id TEXT NOT NULL,
      thread_id TEXT, user_id TEXT NOT NULL, user_name TEXT, text TEXT NOT NULL, due_at TEXT NOT NULL,
      status TEXT DEFAULT 'pending', nudge_after_minutes INTEGER, nudge_at TEXT, nudge_count INTEGER DEFAULT 0,
      max_nudges INTEGER DEFAULT 1, fired_at TEXT, fired_message_ts TEXT, nudge_message_ts TEXT,
      acked_at TEXT, acked_via TEXT, created_at TEXT
    );
    INSERT INTO reminders (platform, channel_id, user_id, text, due_at) VALUES ('slack', 'C_TEST_001', 'U_TEST_001', 'old one-shot', '2026-11-01T09:00:00.000Z');
  `);
  db.close();

  const rows = listReminders({ dbPath, platform: "slack", userId: "U_TEST_001" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].recurrence, null);
  const series = makeSeries(dbPath);
  assert.equal(series.recurrence, "30 9 7 * *");
});

test("create_reminder tool: one series row, requester timezone, preview of next dates", async () => {
  const dbPath = tempDbPath();
  const tools = toolsFor(dbPath);
  const result = await tools.create_reminder.execute({
    text: "Check the monthly traffic report",
    recurrence: "30   9 7 * *\n",
    due_at: `${FUTURE_YEAR}-01-01T00:00:00+01:00`,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.timezone, "Europe/Rome");
  assert.equal(result.recurrence, "30 9 7 * *", "whitespace is normalized before storing");
  assert.equal(result.due_at, `${FUTURE_YEAR}-01-07T08:30:00.000Z`);
  assert.equal(result.next_occurrences.length, 3);
  assert.equal(listReminders({ dbPath, platform: "slack", userId: "U_TEST_001" }).length, 1);

  const listed = await tools.list_reminders.execute({});
  assert.match(listed, /repeats "30 9 7 \* \*" Europe\/Rome\] next/);

  const cancelled = await tools.cancel_reminder.execute({ id: result.id });
  assert.match(cancelled, /no further occurrences/);
});

test("create_reminder tool: a due_at matching the rule is the first occurrence", async () => {
  const tools = toolsFor(tempDbPath());
  const result = await tools.create_reminder.execute({ text: "Standup", recurrence: "0 9 * * *", due_at: `${FUTURE_YEAR}-01-07T09:00:00+01:00` });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.due_at, `${FUTURE_YEAR}-01-07T08:00:00.000Z`);
});

test("create_reminder tool: readable errors for bad input", async () => {
  const tools = toolsFor(tempDbPath(), { reminders: { min_recurrence_minutes: 120 } });
  assert.match((await tools.create_reminder.execute({ text: "x" })).error, /due_at is required/);
  assert.match((await tools.create_reminder.execute({ text: "x", recurrence: "0 * * * *" })).error, /minimum spacing is 120/);
  assert.match((await tools.create_reminder.execute({ text: "x", recurrence: "0 9 * * *", timezone: "Nowhere/Zone" })).error, /Unknown timezone/);
  assert.match((await tools.create_reminder.execute({ text: "x", recurrence: "0 9 1 1 *", until: "2000-01-01T00:00:00Z" })).error, /before the first occurrence/);
  assert.match((await tools.create_reminder.execute({ text: "x", recurrence: "0 9 * * *", until: "soon" })).error, /Could not parse until/);
  const due = new Date(Date.now() + 3600000).toISOString();
  assert.match((await tools.create_reminder.execute({ text: "x", due_at: due, until: due })).error, /only apply to a recurring reminder/);
  assert.match((await tools.create_reminder.execute({ text: "x", due_at: due, timezone: "UTC" })).error, /only apply to a recurring reminder/);
  assert.match((await tools.create_reminder.execute({ text: "x", due_at: due, recurrence: "  \n ", until: due })).error, /recurrence is empty/);
});

test("create_reminder tool: one-shot reminders are unchanged", async () => {
  const dbPath = tempDbPath();
  const tools = toolsFor(dbPath);
  const due = new Date(Date.now() + 3600000).toISOString();
  const result = await tools.create_reminder.execute({ text: "One-off", due_at: due });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.recurrence, undefined);
  const row = getReminder({ dbPath, id: result.id });
  assert.equal(row.recurrence, null);
  assert.equal(row.timezone, null);
});

test("after downtime a stale occurrence nudge does not post before the next occurrence", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath, { recurrence: "0 9 * * *", timeZone: "UTC", dueAt: "2026-11-01T09:00:00.000Z" });
  const messenger = fakeMessenger();
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-11-01T09:00:30Z") });

  // Down until the next morning: both the nudge (11:00) and the next occurrence (09:00) are overdue.
  const result = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-11-02T09:05:00Z") });
  assert.deepEqual(result, { fired: 1, nudged: 0 });
  assert.equal(messenger.posts.length, 2);
  assert.doesNotMatch(messenger.posts[1].text, /Still pending/);
  assert.equal(seriesRows(dbPath, series.id)[0].status, "superseded");
});

test("a series whose until passed during downtime completes without posting", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath, { untilAt: "2026-11-30T00:00:00Z" });
  const messenger = fakeMessenger();
  const result = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-12-01T00:00:00Z") });
  assert.equal(result.fired, 0);
  assert.equal(messenger.posts.length, 0);
  assert.equal(getReminder({ dbPath, id: series.id }).status, "completed");
});

test("a last occurrence picked up just after until still posts", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath, { untilAt: "2026-11-07T08:30:00Z" });
  const messenger = fakeMessenger();
  const result = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-11-07T08:30:20Z") });
  assert.equal(result.fired, 1);
  assert.equal(getReminder({ dbPath, id: series.id }).status, "completed");
});

test("a cancel that lands while the occurrence is being posted wins", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath, { untilAt: "2026-11-08T00:00:00Z" });
  const messenger = {
    chat: {
      async postMessage() {
        cancelReminder({ dbPath, id: series.id, userId: "U_TEST_001" });
        return { ts: "300.001" };
      },
    },
  };
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: new Date("2026-11-07T08:31:00Z") });
  assert.equal(getReminder({ dbPath, id: series.id }).status, "cancelled", "completion must not overwrite the cancel");
  const [occurrence] = seriesRows(dbPath, series.id);
  assert.equal(occurrence.nudge_at, null, "no follow-up after a cancel");
  assert.equal(occurrence.status, "cancelled", "not listed as active for a cancelled series");
});

test("a failed occurrence write still moves the series on instead of re-posting every poll", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath);
  // Make the occurrence INSERT fail while the series row itself stays writable.
  const db = new Database(dbPath);
  db.exec(`CREATE TRIGGER fail_occurrence BEFORE INSERT ON reminders WHEN NEW.series_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
  db.close();
  const messenger = fakeMessenger();
  const now = new Date("2026-11-07T08:31:00Z");
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now });
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now });
  assert.equal(messenger.posts.length, 1);
  assert.equal(getReminder({ dbPath, id: series.id }).due_at, "2026-12-07T08:30:00.000Z");
});

test("normalizeRecurrence collapses whitespace and newlines", () => {
  assert.equal(normalizeRecurrence("  0  9\n* *\t1 "), "0 9 * * 1");
});

test("create_reminder tool: a recurring schedule is refused together with deliver_to", async () => {
  const dbPath = tempDbPath();
  const tools = toolsFor(dbPath);
  const result = await tools.create_reminder.execute({
    text: "Weekly report",
    recurrence: "0 9 * * 1",
    deliver_to: { user: "U_TEST_002" },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /only for reminders in this conversation/);
  assert.deepEqual(listReminders({ dbPath, platform: "slack", userId: "U_TEST_001" }), []);
});

test("an occurrence keeps the series owner, so it is listed where the series was created", async () => {
  const dbPath = tempDbPath();
  const series = makeSeries(dbPath, { ownerPlatform: "slack", ownerWorkspace: "test" });
  await processDueReminders({ dbPath, resolveMessenger: () => fakeMessenger(), logger: silentLogger, now: new Date("2026-11-07T08:30:10Z") });
  const [occurrence] = seriesRows(dbPath, series.id);
  assert.equal(occurrence.owner_platform, "slack");
  assert.equal(occurrence.owner_workspace, "test");
  const listed = listReminders({ dbPath, platform: "slack", userId: "U_TEST_001" }).map((row) => row.id);
  assert.ok(listed.includes(occurrence.id));
});
