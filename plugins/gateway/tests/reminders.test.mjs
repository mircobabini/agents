import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ackReminderByMessage,
  ackRemindersOnReply,
  cancelReminder,
  createReminder,
  getReminder,
  listReminders,
} from "../src/services/reminders/store.js";
import { buildFireText, buildNudgeText, processDueReminders } from "../src/services/reminders/scheduler.js";
import { getMessenger, registerMessenger, unregisterMessenger } from "../src/services/reminders/messengers.js";

function tempDbPath() {
  return join(mkdtempSync(join(tmpdir(), "gateway-reminders-")), "messages.db");
}

function makeReminder(dbPath, overrides = {}) {
  return createReminder({
    dbPath,
    platform: "slack",
    workspace: "acme",
    channelId: "D123",
    threadId: null,
    userId: "U123",
    userName: "Alex",
    text: "Water the garden 🌱",
    dueAt: new Date(Date.now() - 1000).toISOString(),
    nudgeAfterMinutes: 120,
    ...overrides,
  });
}

function fakeMessenger(postedTs = "111.222") {
  const posts = [];
  return {
    posts,
    chat: {
      async postMessage(args) {
        posts.push(args);
        return { ts: postedTs };
      },
    },
  };
}

const silentLogger = { log() {}, error() {} };

test("create/list/cancel round-trip, scoped to owner", () => {
  const dbPath = tempDbPath();
  const row = makeReminder(dbPath);
  assert.equal(row.status, "pending");
  assert.equal(row.text, "Water the garden 🌱");

  assert.equal(listReminders({ dbPath, platform: "slack", userId: "U123" }).length, 1);
  assert.equal(listReminders({ dbPath, platform: "slack", userId: "U999" }).length, 0);

  assert.equal(cancelReminder({ dbPath, id: row.id, userId: "U999" }), false);
  assert.equal(cancelReminder({ dbPath, id: row.id, userId: "U123" }), true);
  assert.equal(getReminder({ dbPath, id: row.id }).status, "cancelled");
});

test("due reminder fires once with pre-rendered text and schedules a nudge", async () => {
  const dbPath = tempDbPath();
  const row = makeReminder(dbPath);
  const messenger = fakeMessenger("100.001");

  const result = await processDueReminders({
    dbPath,
    resolveMessenger: () => messenger,
    logger: silentLogger,
  });
  assert.equal(result.fired, 1);
  assert.equal(messenger.posts.length, 1);
  assert.equal(messenger.posts[0].channel, "D123");
  assert.equal(messenger.posts[0].text, buildFireText(row));
  assert.match(messenger.posts[0].text, /<@U123>/);

  const fired = getReminder({ dbPath, id: row.id });
  assert.equal(fired.status, "fired");
  assert.equal(fired.fired_message_ts, "100.001");
  assert.ok(fired.nudge_at);

  // Second pass: nudge not due yet, nothing posts.
  const second = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger });
  assert.equal(second.fired + second.nudged, 0);
  assert.equal(messenger.posts.length, 1);
});

test("future reminders do not fire", async () => {
  const dbPath = tempDbPath();
  makeReminder(dbPath, { dueAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() });
  const messenger = fakeMessenger();
  const result = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger });
  assert.equal(result.fired, 0);
  assert.equal(messenger.posts.length, 0);
});

test("unacknowledged reminder nudges once, then stops", async () => {
  const dbPath = tempDbPath();
  const row = makeReminder(dbPath);
  const messenger = fakeMessenger("100.002");
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger });

  // Pretend the nudge window elapsed.
  const future = new Date(Date.now() + 121 * 60 * 1000);
  const result = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: future });
  assert.equal(result.nudged, 1);
  assert.equal(messenger.posts.length, 2);
  assert.equal(messenger.posts[1].text, buildNudgeText(getReminder({ dbPath, id: row.id })));

  const after = getReminder({ dbPath, id: row.id });
  assert.equal(after.nudge_count, 1);
  assert.equal(after.nudge_at, null, "max_nudges=1 → no further nudge scheduled");

  // Way in the future: still nothing more.
  const later = new Date(Date.now() + 1000 * 60 * 60 * 24);
  const third = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: later });
  assert.equal(third.fired + third.nudged, 0);
});

test("reaction ack is owner-only and matches fire or nudge message", async () => {
  const dbPath = tempDbPath();
  const row = makeReminder(dbPath);
  const messenger = fakeMessenger("100.003");
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger });

  assert.equal(ackReminderByMessage({ dbPath, platform: "slack", messageTs: "100.003", userId: "U999" }), null);
  const acked = ackReminderByMessage({ dbPath, platform: "slack", messageTs: "100.003", userId: "U123" });
  assert.equal(acked.id, row.id);

  const after = getReminder({ dbPath, id: row.id });
  assert.equal(after.status, "acknowledged");
  assert.equal(after.acked_via, "reaction");
});

test("owner reply in the channel acks fired reminders and cancels the nudge", async () => {
  const dbPath = tempDbPath();
  const row = makeReminder(dbPath);
  const messenger = fakeMessenger();
  await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger });

  // Pending reminders (not yet fired) are untouched by replies.
  const pending = makeReminder(dbPath, { dueAt: new Date(Date.now() + 3600000).toISOString() });

  assert.equal(ackRemindersOnReply({ dbPath, platform: "slack", channelId: "OTHER", userId: "U123" }), 0);
  assert.equal(ackRemindersOnReply({ dbPath, platform: "slack", channelId: "D123", userId: "U123" }), 1);

  assert.equal(getReminder({ dbPath, id: row.id }).acked_via, "reply");
  assert.equal(getReminder({ dbPath, id: pending.id }).status, "pending");

  // Acked reminder no longer nudges.
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const result = await processDueReminders({ dbPath, resolveMessenger: () => messenger, logger: silentLogger, now: future });
  assert.equal(result.nudged, 0);
});

test("missing platform messenger leaves the reminder pending for retry", async () => {
  const dbPath = tempDbPath();
  const row = makeReminder(dbPath, { platform: "discord", workspace: "dm" });
  const result = await processDueReminders({ dbPath, resolveMessenger: () => null, logger: silentLogger });
  assert.equal(result.fired, 0);
  assert.equal(getReminder({ dbPath, id: row.id }).status, "pending");
});

test("messenger registry falls back to the platform wildcard", () => {
  const messenger = fakeMessenger();
  registerMessenger("discord", "*", messenger);
  assert.equal(getMessenger("discord", "guild-123"), messenger);
  assert.equal(getMessenger("discord", "dm"), messenger);
  assert.equal(getMessenger("slack", "acme"), null);
  unregisterMessenger("discord", "*");
  assert.equal(getMessenger("discord", "guild-123"), null);
});
