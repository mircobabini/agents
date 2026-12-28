import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dropOldestWatchedThread,
  getActiveWatchedThreads,
  getWatchedThreadsCount,
  registerWatchedThread,
  updateWatchedThread,
} from "../src/history/store.js";

const CHANNEL = "C_TEST_001";
const WORKSPACE = "test-workspace";

function freshDb() {
  return join(mkdtempSync(join(tmpdir(), "watched-thread-expiry-")), "history.db");
}

// An ISO expiry earlier the same UTC day used to compare greater than
// datetime('now') because "T" sorts after " ", keeping the watch alive until midnight.
test("a watch whose ISO expiry passed earlier today is no longer active", () => {
  const dbPath = freshDb();
  registerWatchedThread({ dbPath, threadTs: "1.1", channelId: CHANNEL, workspace: WORKSPACE, lastBotMessageTs: "1.2" });
  registerWatchedThread({ dbPath, threadTs: "2.1", channelId: CHANNEL, workspace: WORKSPACE, lastBotMessageTs: "2.2" });
  const now = new Date();
  const startOfDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const expired = new Date(Math.max(startOfDay, now.getTime() - 60 * 1000)).toISOString();
  updateWatchedThread({ dbPath, threadTs: "1.1", channelId: CHANNEL, updates: { watchUntilAt: expired } });

  const active = getActiveWatchedThreads({ dbPath, workspace: WORKSPACE }).map((row) => row.thread_ts);
  assert.deepEqual(active, ["2.1"]);
  assert.equal(getWatchedThreadsCount({ dbPath, workspace: WORKSPACE }), 1);
  assert.deepEqual(getActiveWatchedThreads({ dbPath }).map((row) => row.thread_ts), ["2.1"]);
  assert.equal(getWatchedThreadsCount({ dbPath }), 1);
});

test("legacy space-separated expiries compare as datetimes too", () => {
  const dbPath = freshDb();
  registerWatchedThread({ dbPath, threadTs: "4.1", channelId: CHANNEL, workspace: WORKSPACE, lastBotMessageTs: "4.2" });
  registerWatchedThread({ dbPath, threadTs: "5.1", channelId: CHANNEL, workspace: WORKSPACE, lastBotMessageTs: "5.2" });
  const sqlite = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  updateWatchedThread({ dbPath, threadTs: "4.1", channelId: CHANNEL, updates: { watchUntilAt: sqlite(Date.now() + 60 * 60 * 1000) } });
  updateWatchedThread({ dbPath, threadTs: "5.1", channelId: CHANNEL, updates: { watchUntilAt: sqlite(Date.now() - 60 * 60 * 1000) } });
  assert.deepEqual(getActiveWatchedThreads({ dbPath, workspace: WORKSPACE }).map((row) => row.thread_ts), ["4.1"]);
});

test("at the cap, eviction drops a live watch rather than an expired leftover", () => {
  const dbPath = freshDb();
  registerWatchedThread({ dbPath, threadTs: "0.1", channelId: CHANNEL, workspace: WORKSPACE, lastBotMessageTs: "0.2" });
  updateWatchedThread({ dbPath, threadTs: "0.1", channelId: CHANNEL, updates: { watchUntilAt: new Date(Date.now() - 60 * 1000).toISOString(), startedAt: "2000-01-01 00:00:00" } });
  for (let i = 1; i <= 10; i += 1) {
    registerWatchedThread({ dbPath, threadTs: `${i}.1`, channelId: CHANNEL, workspace: WORKSPACE, lastBotMessageTs: `${i}.2` });
    updateWatchedThread({ dbPath, threadTs: `${i}.1`, channelId: CHANNEL, updates: { startedAt: new Date(Date.now() - (20 - i) * 60 * 1000).toISOString() } });
  }
  assert.equal(getWatchedThreadsCount({ dbPath, workspace: WORKSPACE }), 10);
  const dropped = dropOldestWatchedThread({ dbPath, workspace: WORKSPACE });
  assert.equal(dropped.thread_ts, "1.1");
  registerWatchedThread({ dbPath, threadTs: "11.1", channelId: CHANNEL, workspace: WORKSPACE, lastBotMessageTs: "11.2" });
  assert.equal(getWatchedThreadsCount({ dbPath, workspace: WORKSPACE }), 10);
});
