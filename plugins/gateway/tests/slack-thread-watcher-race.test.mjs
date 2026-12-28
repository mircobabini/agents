import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackThreadWatcher } from "../src/platforms/slack/thread-watcher.js";
import { getWatchedThread } from "../src/history/store.js";

const BOT = "U_BOT_001";
const HUMAN = "U_TEST_001";
const CHANNEL = "C_TEST_001";
const THREAD = "1700000000.000100";

const silentLogger = { log() {}, warn() {}, error() {} };

function setup({ recheckMessages, recheckError = null }) {
  const dbPath = join(mkdtempSync(join(tmpdir(), "thread-watcher-race-")), "history.db");
  const deployment = { history: { db_path: dbPath }, identity: { assistant_name: "Assistant" } };
  const calls = { replies: [], postMessage: [], decider: 0, lookupUser: 0 };
  const initialMessages = [
    { ts: THREAD, user: HUMAN, text: "Can someone check the example report?" },
    { ts: "1700000001.000100", user: BOT, text: "Sure, what should I look at?" },
    { ts: "1700000002.000100", user: HUMAN, text: "the totals look off" },
  ];
  const slackClient = {
    conversations: {
      replies: async (args) => {
        calls.replies.push(args);
        if (args.oldest) {
          if (recheckError) throw recheckError;
          return { messages: recheckMessages };
        }
        return { messages: initialMessages };
      },
    },
    chat: {
      postMessage: async (args) => {
        calls.postMessage.push(args);
        return { ts: "1700000009.000100" };
      },
      update: async () => ({}),
      delete: async () => ({}),
    },
    reactions: { add: async () => ({}) },
  };
  const helpers = {
    normalizeSlackText: (text) => text,
    lookupUser: async () => {
      calls.lookupUser += 1;
      throw new Error("stop after the turn path starts");
    },
  };
  const watcher = new SlackThreadWatcher({
    deployment,
    slackClient,
    botUserId: BOT,
    botToken: "xoxb-test",
    workspace: "test-workspace",
    logger: silentLogger,
    helpers,
    responseDecider: async () => {
      calls.decider += 1;
      return { respond: true, reason: "test" };
    },
  });
  watcher.registerThread({ threadTs: THREAD, channelId: CHANNEL, workspace: "test-workspace", botMessageTs: "1700000001.000100" });
  const thread = getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL });
  return { watcher, thread, calls, dbPath };
}

test("watcher does not start a turn when a mention arrived during the decision", async () => {
  const { watcher, thread, calls, dbPath } = setup({
    recheckMessages: [
      { ts: THREAD, user: HUMAN, text: "Can someone check the example report?" },
      { ts: "1700000003.000100", user: HUMAN, text: `<@${BOT}> please open a record for this` },
    ],
  });
  await watcher.checkThread(thread);
  assert.equal(calls.decider, 1);
  const recheck = calls.replies.find((args) => args.oldest);
  assert.ok(recheck, "re-reads the thread tail before starting a turn");
  assert.equal(recheck.oldest, "1700000002.000100");
  assert.equal(calls.postMessage.length, 0, "no placeholder posted");
  assert.equal(calls.lookupUser, 0, "turn path never started");
  const after = getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL });
  assert.equal(after.status, "active");
  assert.ok(after.next_check_at, "rescheduled for the next poll");
});

test("watcher does not start a turn when the bot replied during the decision", async () => {
  const { watcher, thread, calls } = setup({
    recheckMessages: [{ ts: "1700000003.000100", user: BOT, text: "Thinking..." }],
  });
  await watcher.checkThread(thread);
  assert.equal(calls.postMessage.length, 0);
  assert.equal(calls.lookupUser, 0);
});

test("watcher skips the turn when the pre-turn re-check fails", async () => {
  const { watcher, thread, calls } = setup({ recheckMessages: [], recheckError: new Error("ratelimited") });
  await watcher.checkThread(thread);
  assert.equal(calls.postMessage.length, 0);
  assert.equal(calls.lookupUser, 0);
});

test("watcher proceeds to the turn when the thread did not move", async () => {
  // Slack may return the parent message alongside an empty tail.
  const { watcher, thread, calls } = setup({
    recheckMessages: [{ ts: THREAD, user: HUMAN, text: "Can someone check the example report?" }],
  });
  await watcher.checkThread(thread);
  assert.equal(calls.decider, 1);
  assert.equal(calls.lookupUser, 1, "turn path started");
});
