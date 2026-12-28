import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackThreadWatcher } from "../src/platforms/slack/thread-watcher.js";
import { getWatchedThread } from "../src/history/store.js";
import { shouldSkipEmptyReply, stripSpecialTokens } from "../src/runtime/turn-handler.js";
import { decideCategory, AMBIENT_CATEGORIES } from "../src/runtime/ambient-classifier.js";

const BOT = "U_BOT_001";
const HUMAN = "U_TEST_001";
const CHANNEL = "C_TEST_001";
const THREAD = "1700000000.000100";
const silentLogger = { log() {}, warn() {}, error() {} };

test("stripSpecialTokens empties a reply made only of leaked tokens", () => {
  assert.equal(stripSpecialTokens("<|eos|>"), "");
  assert.equal(stripSpecialTokens("&lt;|eos|&gt;"), "");
  assert.equal(stripSpecialTokens("Done.<|im_end|>"), "Done.");
  assert.equal(stripSpecialTokens("Done.<|end_of_turn_2|>"), "Done.");
  assert.equal(stripSpecialTokens("a | b | c"), "a | b | c");
  // A token mentioned mid-reply (an answer about chat templates) stays.
  assert.equal(stripSpecialTokens("`<|im_end|>` ends a turn"), "`<|im_end|>` ends a turn");
  assert.equal(stripSpecialTokens(""), "");
});

test("decideCategory sends the rules without the JSON instructions and returns the choice", async () => {
  let sent;
  const category = await decideCategory({
    modelId: "typesafe/jev-1.14",
    system: "Rules here.\n\nRespond with ONLY a JSON object:\n{\"reply\": true}",
    prompt: "Message under review: how do I add a level?",
    categories: AMBIENT_CATEGORIES,
    decideImpl: async (req) => { sent = req; return { answers: { category: { choice: "question" } } }; },
  });
  assert.equal(category, "question");
  assert.equal(sent.state.rules, "Rules here.");
  assert.deepEqual(Object.keys(sent.questions.category.criteria), AMBIENT_CATEGORIES);
});

test("decideCategory throws on an answer outside the categories", async () => {
  await assert.rejects(decideCategory({
    modelId: "typesafe/jev-1.14",
    system: "x",
    prompt: "y",
    categories: ["respond", "ignore"],
    decideImpl: async () => ({ answers: { category: { choice: "maybe" } } }),
  }));
});

test("watcher judges an ignored message once, not on every poll", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "thread-watcher-seen-")), "history.db");
  const messages = [
    { ts: THREAD, user: HUMAN, text: "question" },
    { ts: "1700000001.000100", user: BOT, text: "answer" },
    { ts: "1700000002.000100", user: HUMAN, text: "<@U_OTHER> can you look at this?" },
  ];
  let decided = 0;
  const watcher = new SlackThreadWatcher({
    deployment: { history: { db_path: dbPath }, identity: { assistant_name: "Assistant" } },
    slackClient: {
      conversations: { replies: async () => ({ messages }) },
      chat: { postMessage: async () => ({}), update: async () => ({}), delete: async () => ({}) },
      reactions: { add: async () => ({}) },
    },
    botUserId: BOT,
    botToken: "xoxb-test",
    workspace: "test-workspace",
    logger: silentLogger,
    helpers: { normalizeSlackText: (t) => t },
    responseDecider: async () => { decided += 1; return { respond: false, action: "ignore", reason: "aimed at someone else" }; },
  });
  watcher.registerThread({ threadTs: THREAD, channelId: CHANNEL, workspace: "test-workspace", botMessageTs: "1700000001.000100" });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }));
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }));
  assert.equal(decided, 1);

  messages.push({ ts: "1700000003.000100", user: HUMAN, text: "anyone?" });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }));
  assert.equal(decided, 2);
});

test("an @mention stop in a watched thread ends the watch with ✌️ and no turn", async () => {
  const { SlackWorkspaceClient } = await import("../src/platforms/slack/workspace-client.js");
  const dbPath = join(mkdtempSync(join(tmpdir(), "mention-stop-")), "history.db");
  const watcher = new SlackThreadWatcher({
    deployment: { history: { db_path: dbPath } },
    slackClient: {},
    botUserId: BOT,
    workspace: "test-workspace",
    logger: silentLogger,
    helpers: {},
  });
  watcher.registerThread({ threadTs: THREAD, channelId: CHANNEL, workspace: "test-workspace", botMessageTs: "1700000001.000100" });
  const reactions = [];
  const self = { deployment: { history: { db_path: dbPath } }, workspace: "test-workspace", logger: silentLogger };
  const client = { reactions: { add: async (args) => { reactions.push(args); } } };
  const event = { channel: CHANNEL, ts: "1700000005.000100", thread_ts: THREAD, user: HUMAN };

  const handled = await SlackWorkspaceClient.prototype.handleThreadStop.call(self, { client, event, isDM: false, text: "stop", assistantName: "Botley" });
  assert.equal(handled, true);
  assert.equal(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }).status, "stopped");
  assert.deepEqual(reactions, [{ channel: CHANNEL, timestamp: event.ts, name: "v" }]);

  // A second stop, a DM, or a non-stop message falls through to the normal turn.
  assert.equal(await SlackWorkspaceClient.prototype.handleThreadStop.call(self, { client, event, isDM: false, text: "stop", assistantName: "Botley" }), false);
  assert.equal(await SlackWorkspaceClient.prototype.handleThreadStop.call(self, { client, event, isDM: true, text: "stop", assistantName: "Botley" }), false);
  assert.equal(await SlackWorkspaceClient.prototype.handleThreadStop.call(self, { client, event: { ...event, thread_ts: undefined }, isDM: false, text: "stop", assistantName: "Botley" }), false);
});

test("shouldSkipEmptyReply skips only empty, tool-less channel turns", () => {
  const noTools = { steps: [{}] };
  assert.equal(shouldSkipEmptyReply({ responseText: "", context: { isDM: false }, result: noTools }), true);
  assert.equal(shouldSkipEmptyReply({ responseText: stripSpecialTokens("<|eos|>"), context: { isDM: false }, result: noTools }), true);
  assert.equal(shouldSkipEmptyReply({ responseText: "", context: { isDM: true }, result: noTools }), false);
  assert.equal(shouldSkipEmptyReply({ responseText: "", context: { isDM: false }, result: { steps: [{ toolCalls: [{ toolName: "x" }] }] } }), false);
  assert.equal(shouldSkipEmptyReply({ responseText: "hi", context: { isDM: false }, result: noTools }), false);
});

test("Slack watcher judges human follow-ups even when another bot replied last, using self as lastBotMessage", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "thread-watcher-other-bot-")), "history.db");
  const messages = [
    { ts: THREAD, user: HUMAN, text: "check this" },
    { ts: "1700000001.000100", user: BOT, text: "Botley initial" },
    { ts: "1700000002.000100", user: HUMAN, text: "both of you look" },
    { ts: "1700000003.000100", user: "U_OTHER_BOT", bot_id: "B_OTHER", text: "Other bot reply" },
  ];
  const decisions = [];
  const watcher = new SlackThreadWatcher({
    deployment: { history: { db_path: dbPath }, identity: { assistant_name: "Botley" } },
    slackClient: {
      conversations: { replies: async () => ({ messages }) },
      chat: { postMessage: async () => ({}), update: async () => ({}), delete: async () => ({}) },
      reactions: { add: async () => ({}) },
    },
    botUserId: BOT,
    botToken: "xoxb-test",
    workspace: "test-workspace",
    logger: silentLogger,
    helpers: { normalizeSlackText: (t) => t },
    responseDecider: async (args) => {
      decisions.push(args);
      return { respond: false, action: "ignore", reason: "checked" };
    },
  });
  watcher.registerThread({ threadTs: THREAD, channelId: CHANNEL, workspace: "test-workspace", botMessageTs: "1700000001.000100" });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }));
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].lastBotMessage, "Botley initial");
  assert.deepEqual(decisions[0].newMessages.map((m) => m.ts), ["1700000002.000100"]);
  assert.equal(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }).last_bot_message_ts, "1700000003.000100");
});

test("SlackThreadWatcher stops watching on staff takeover (roster id or staff profile)", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "thread-watcher-takeover-")), "history.db");
  let messages = [];
  let decided = 0;
  let ambientOverrides = {};
  const makeWatcher = () => new SlackThreadWatcher({
    deployment: {
      history: { db_path: dbPath },
      identity: { assistant_name: "Botley" },
      acl: {
        workspaces: {
          "test-ws": {
            ambient_replies: {
              channels: ["community"],
              staff_profiles: ["team"],
              staff: [{ name: "RosterStaff", slack_ids: ["U_ROSTER"] }],
              ...ambientOverrides,
            },
          },
        },
      },
    },
    slackClient: {
      conversations: { replies: async () => ({ messages }) },
      chat: { postMessage: async () => ({}), update: async () => ({}), delete: async () => ({}) },
      reactions: { add: async () => ({}) },
      users: {
        info: async ({ user }) => ({
          user: {
            id: user,
            name: user,
            profile: { email: user === "U_PROFILE" ? "team@example.com" : "member@example.com" },
          },
        }),
      },
    },
    botUserId: BOT,
    botToken: "xoxb-test",
    workspace: "test-ws",
    logger: silentLogger,
    helpers: {
      normalizeSlackText: (t) => t,
      lookupUser: async (client, id) => {
        const res = await client.users.info({ user: id });
        return { id, name: res.user.name, email: res.user.profile.email };
      },
      resolveUser: (_dep, user) => ({
        profileName: user.email === "team@example.com" ? "team" : "community",
        permissionLevel: "member",
      }),
    },
    responseDecider: async () => {
      decided += 1;
      return { respond: false, action: "ignore", reason: "test" };
    },
  });

  const watcher = makeWatcher();

  // Roster slack_ids match stops watch without responseDecider.
  messages = [
    { ts: THREAD, user: HUMAN, text: "question" },
    { ts: "1700000001.000100", user: BOT, text: "answer" },
    { ts: "1700000002.000100", user: "U_ROSTER", text: "Hi there, try this" },
  ];
  watcher.registerThread({ threadTs: THREAD, channelId: "C_R1", workspace: "test-ws", botMessageTs: "1700000001.000100" });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: "C_R1" }));
  assert.equal(getWatchedThread({ dbPath, threadTs: THREAD, channelId: "C_R1" }).status, "stopped");
  assert.equal(decided, 0);

  // staff_profiles match via lookupUser/resolveUser stops watch.
  messages = [
    { ts: THREAD, user: HUMAN, text: "question" },
    { ts: "1700000001.000100", user: BOT, text: "answer" },
    { ts: "1700000002.000100", user: "U_PROFILE", text: "Here is the answer" },
  ];
  watcher.registerThread({ threadTs: THREAD, channelId: "C_R2", workspace: "test-ws", botMessageTs: "1700000001.000100" });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: "C_R2" }));
  assert.equal(getWatchedThread({ dbPath, threadTs: THREAD, channelId: "C_R2" }).status, "stopped");
  assert.equal(decided, 0);

  // Staff-started thread does not trigger takeover.
  messages = [
    { ts: THREAD, user: "U_ROSTER", text: "staff question" },
    { ts: "1700000001.000100", user: BOT, text: "answer" },
    { ts: "1700000002.000100", user: "U_ROSTER", text: "follow-up" },
  ];
  watcher.registerThread({ threadTs: THREAD, channelId: "C_R3", workspace: "test-ws", botMessageTs: "1700000001.000100" });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: "C_R3" }));
  assert.equal(getWatchedThread({ dbPath, threadTs: THREAD, channelId: "C_R3" }).status, "active");
  assert.equal(decided, 1);

  // Staff @mentioning bot does not trigger takeover.
  messages = [
    { ts: THREAD, user: HUMAN, text: "question" },
    { ts: "1700000001.000100", user: BOT, text: "answer" },
    { ts: "1700000002.000100", user: "U_ROSTER", text: `<@${BOT}> check again` },
  ];
  watcher.registerThread({ threadTs: THREAD, channelId: "C_R4", workspace: "test-ws", botMessageTs: "1700000001.000100" });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: "C_R4" }));
  assert.equal(getWatchedThread({ dbPath, threadTs: THREAD, channelId: "C_R4" }).status, "active");
  assert.equal(decided, 1);

  // staff_takeover: false disables takeover.
  ambientOverrides = { staff_takeover: false };
  const watcherOff = makeWatcher();
  messages = [
    { ts: THREAD, user: HUMAN, text: "question" },
    { ts: "1700000001.000100", user: BOT, text: "answer" },
    { ts: "1700000002.000100", user: "U_ROSTER", text: "Hi there, try this" },
  ];
  watcherOff.registerThread({ threadTs: THREAD, channelId: "C_R5", workspace: "test-ws", botMessageTs: "1700000001.000100" });
  await watcherOff.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: "C_R5" }));
  assert.equal(getWatchedThread({ dbPath, threadTs: THREAD, channelId: "C_R5" }).status, "active");
  assert.equal(decided, 2);
});
