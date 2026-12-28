import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  SlackAmbientResponder,
  checkStaffMention,
  gateAmbientGroup,
  isChannelStaffActive,
  undecidedRemainder,
  groupBursts,
  isStaffAt,
  resolveAmbientConfig,
} from "../src/platforms/slack/ambient-replies.js";
import { buildAmbientSystemPrompt, classifyAmbientMessage, classifyStaffMention, parseAmbientVerdict } from "../src/runtime/ambient-classifier.js";
import { getAmbientDecision } from "../src/history/store.js";

const HOUR = 3_600_000;
const ts = (ms) => (ms / 1000).toFixed(6);

function deployment(overrides = {}, dbPath = null) {
  return {
    identity: { assistant_name: "Botley" },
    history: { db_path: dbPath },
    acl: {
      workspaces: {
        acme: {
          ambient_replies: {
            channels: ["#help"],
            wait_minutes: 30,
            staff_profiles: ["team"],
            staff: [
              { name: "Pat", slack_ids: ["UPAT"] },
              { name: "Sam", emails: ["sam@example.com"], left: "2026-03-01" },
            ],
            ...overrides,
          },
        },
      },
    },
  };
}

test("resolveAmbientConfig needs channels and reads the roster", () => {
  assert.equal(resolveAmbientConfig({}, "acme"), null);
  assert.equal(resolveAmbientConfig(deployment({ channels: [] }), "acme"), null);
  assert.equal(resolveAmbientConfig(deployment({ enabled: false }), "acme"), null);
  const config = resolveAmbientConfig(deployment(), "acme");
  assert.deepEqual(config.channels, [{ name: "help", waitMs: 30 * 60_000, quietWaitMs: null, staffQuestions: false }]);
  const mixed = resolveAmbientConfig(deployment({ channels: ["help", { name: "#bot-testing", wait_minutes: 2, staff_questions: true }] }), "acme");
  assert.equal(mixed.channels[1].staffQuestions, true);
  assert.deepEqual(mixed.channels.map((c) => [c.name, c.waitMs]), [["help", 1_800_000], ["bot-testing", 120_000]]);
  assert.equal(config.waitMs, 30 * 60_000);
  assert.equal(config.staff[1].leftMs, Date.parse("2026-03-01"));
});

test("isStaffAt honors left dates, roster ids, profiles, and admins", () => {
  const config = resolveAmbientConfig(deployment(), "acme");
  const before = Date.parse("2026-02-15");
  const after = Date.parse("2026-04-01");
  assert.equal(isStaffAt(config, { userId: "UPAT" }, after), true);
  assert.equal(isStaffAt(config, { userId: "USAM", email: "Sam@Example.com" }, before), true);
  // A former staffer still mapped to a staff profile stops counting after leaving.
  assert.equal(isStaffAt(config, { userId: "USAM", email: "sam@example.com", profileName: "team" }, after), false);
  assert.equal(isStaffAt(config, { userId: "UNEW", profileName: "team" }, after), true);
  assert.equal(isStaffAt(config, { userId: "UADM", permissionLevel: "admin" }, after), true);
  assert.equal(isStaffAt(config, { userId: "UMEM", profileName: "community" }, after), false);
});

test("groupBursts joins one author's back-to-back posts and drops non-questions", () => {
  const base = Date.parse("2026-05-01T12:00:00Z");
  const messages = [
    { user: "UA", ts: ts(base), text: "Hello everyone" },
    { user: "UA", ts: ts(base + 60_000), text: "My checkout fails" },
    { user: "UA", ts: ts(base + 9 * 60_000), text: "screenshot", subtype: "file_share" },
    { user: "UB", ts: ts(base + 10 * 60_000), text: "Different question" },
    { user: "UA", ts: ts(base + 40 * 60_000), text: "Later, separate" },
    { user: "UC", ts: ts(base + 41 * 60_000), text: "joined", subtype: "channel_join" },
    { bot_id: "B1", ts: ts(base + 42 * 60_000), text: "bot post" },
    { user: "UD", ts: ts(base + 43 * 60_000), thread_ts: ts(base), text: "a thread reply" },
  ];
  const groups = groupBursts(messages, 10 * 60_000);
  assert.deepEqual(groups.map((g) => [g.head.user, g.messages.length]), [["UA", 3], ["UB", 1], ["UA", 1]]);
});

test("gateAmbientGroup waits for staff, then skips answered or staff-authored threads", () => {
  const config = resolveAmbientConfig(deployment(), "acme");
  const askedMs = Date.parse("2026-05-01T12:00:00Z");
  const group = { head: { user: "UMEM", ts: ts(askedMs), text: "How do I?" }, messages: [{ user: "UMEM", ts: ts(askedMs), text: "How do I?" }] };
  const people = { UMEM: { userId: "UMEM", profileName: "community" }, UPAT: { userId: "UPAT" }, UOTHER: { userId: "UOTHER" } };
  const gate = (extra) => gateAmbientGroup({ group, people, config, botUserId: "UBOT", nowMs: askedMs + 31 * 60_000, ...extra });

  assert.equal(gate({ nowMs: askedMs + 10 * 60_000 }).action, "wait");
  assert.equal(gate().action, "classify");
  assert.equal(gate({ replies: [{ user: "UOTHER", ts: ts(askedMs + 60_000), text: "try this" }] }).action, "classify");
  assert.equal(gate({ replies: [{ user: "UPAT", ts: ts(askedMs + 60_000), text: "on it" }] }).reason, "staff_replied");
  assert.equal(gate({ replies: [{ user: "UBOT", ts: ts(askedMs + 60_000) }] }).reason, "bot_replied");
  assert.equal(gate({ nowMs: askedMs + 13 * HOUR }).reason, "too_old");
  assert.equal(gate({ people: { ...people, UMEM: { userId: "UMEM", permissionLevel: "admin" } } }).reason, "staff_author");
  assert.equal(gate({ people: { ...people, UMEM: { userId: "UMEM", permissionLevel: "admin" } }, staffQuestions: true }).action, "classify");
  const mention = { head: { ...group.head, text: "<@UBOT> help" }, messages: [{ ...group.head, text: "<@UBOT> help" }] };
  assert.equal(gate({ group: mention }).reason, "mentioned");
});

test("former staff replies count only while they were staff", () => {
  const config = resolveAmbientConfig(deployment(), "acme");
  const people = { UMEM: { userId: "UMEM" }, USAM: { userId: "USAM", email: "sam@example.com" } };
  const at = (iso) => {
    const askedMs = Date.parse(iso);
    const group = { head: { user: "UMEM", ts: ts(askedMs) }, messages: [{ user: "UMEM", ts: ts(askedMs) }] };
    return gateAmbientGroup({ group, people, config, nowMs: askedMs + HOUR, replies: [{ user: "USAM", ts: ts(askedMs + 60_000) }] }).action;
  };
  assert.equal(at("2026-02-10T12:00:00Z"), "skip");
  assert.equal(at("2026-04-10T12:00:00Z"), "classify");
});

test("parseAmbientVerdict tolerates fences and unknown categories", () => {
  assert.deepEqual(parseAmbientVerdict('```json\n{"reply": true, "category": "question", "reason": "how-to"}\n```'), { reply: true, category: "question", reason: "how-to" });
  assert.equal(parseAmbientVerdict('{"reply": "yes", "category": "weird"}').reply, false);
  assert.equal(parseAmbientVerdict('{"reply": false, "category": "weird"}').category, "unknown");
  assert.throws(() => parseAmbientVerdict("no json"));
});

test("classifyAmbientMessage reports generator failures as errors", async () => {
  const ok = await classifyAmbientMessage({
    question: { text: "How do I add a level?" },
    product: "Acme Widgets",
    generate: async ({ system, prompt }) => {
      assert.match(system, /Acme Widgets/);
      assert.match(prompt, /How do I add a level/);
      return '{"reply": true, "category": "question", "reason": "setup"}';
    },
  });
  assert.equal(ok.reply, true);
  const failed = await classifyAmbientMessage({ question: { text: "x" }, generate: async () => { throw new Error("down"); } });
  assert.equal(failed.category, "error");
  assert.equal(failed.reply, false);
});

test("SlackAmbientResponder replies once to an unanswered question and records skips", async () => {
  const dbPath = path.join(mkdtempSync(path.join(tmpdir(), "ambient-")), "messages.db");
  const nowMs = Date.parse("2026-05-01T13:00:00Z");
  const asked = Date.parse("2026-05-01T12:00:00Z");
  const users = {
    UMEM: { id: "UMEM", real_name: "Member", profile: { email: "member@example.org" } },
    UTWO: { id: "UTWO", real_name: "Other", profile: { email: "other@example.org" } },
    UPAT: { id: "UPAT", real_name: "Pat", profile: { email: "pat@example.com" } },
  };
  const client = {
    conversations: {
      list: async () => ({ channels: [{ id: "CHELP", name: "help", is_member: true }, { id: "COFF", name: "off", is_member: true }] }),
      history: async ({ channel }) => ({
        messages: channel === "CHELP" ? [
          { user: "UMEM", ts: ts(asked), text: "How do I add a level?" },
          { user: "UTWO", ts: ts(asked + 5 * 60_000), text: "Checkout broke", reply_count: 1 },
          { user: "UPAT", ts: ts(asked + 6 * 60_000), text: "Office hours today" },
        ] : [],
      }),
      replies: async ({ ts: parent }) => ({ messages: [{ user: "UTWO", ts: parent }, { user: "UPAT", ts: ts(asked + 7 * 60_000), text: "Looking" }] }),
    },
    users: { info: async ({ user }) => ({ user: users[user] }) },
  };
  const replied = [];
  const classified = [];
  const responder = new SlackAmbientResponder({
    deployment: deployment({}, dbPath),
    workspace: "acme",
    client,
    botUserId: "UBOT",
    logger: { log() {}, warn() {} },
    now: () => nowMs,
    classify: async (input) => {
      classified.push(input.question.text);
      return { reply: true, category: "question", reason: "setup" };
    },
    onReply: async (payload) => replied.push(payload),
  });

  await responder.sweep();
  await responder.sweep();

  assert.deepEqual(classified, ["How do I add a level?"]);
  assert.equal(replied.length, 1);
  assert.equal(replied[0].group.head.user, "UMEM");
  assert.equal(replied[0].channel.id, "CHELP");
  const decision = (messageTs) => getAmbientDecision({ dbPath, workspace: "acme", channelId: "CHELP", messageTs })?.category;
  assert.equal(decision(ts(asked + 5 * 60_000)), "staff_replied");
  assert.equal(decision(ts(asked + 6 * 60_000)), "staff_author");
});

test("checkStaffMention classifies staff mentions only when enabled", async () => {
  const calls = [];
  const classify = async (input) => {
    calls.push(input);
    return { reply: false, category: "referenced", reason: "welcome post" };
  };
  const args = { atMs: Date.parse("2026-04-01"), text: "Tag @Botley for quick help", userName: "Pat", channelName: "community", assistantName: "Botley", classify };
  const off = resolveAmbientConfig(deployment(), "acme");
  const on = resolveAmbientConfig(deployment({ staff_mention_check: true, classifier_model: "test/model" }), "acme");

  assert.equal(await checkStaffMention({ ...args, config: off, person: { userId: "UPAT" } }), null);
  assert.equal(await checkStaffMention({ ...args, config: on, person: { userId: "UMEM" } }), null);
  // Former staff after `left` count as members.
  assert.equal(await checkStaffMention({ ...args, config: on, person: { userId: "USAM", email: "sam@example.com" } }), null);
  assert.equal(calls.length, 0);

  const verdict = await checkStaffMention({ ...args, config: on, person: { userId: "UPAT" } });
  assert.equal(verdict.reply, false);
  const viaProfile = await checkStaffMention({ ...args, config: on, person: { userId: "UNEW", profileName: "team" } });
  assert.equal(viaProfile.reply, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].modelId, "test/model");
  assert.equal(calls[0].text, "Tag @Botley for quick help");
});

test("classifyStaffMention parses verdicts and fails open", async () => {
  const skip = await classifyStaffMention({
    text: "Welcome! Tag @Botley for help.",
    assistantName: "Botley",
    generate: async ({ system, prompt }) => {
      assert.match(system, /mentions Botley in passing|only mentions Botley/);
      assert.match(prompt, /Tag @Botley for help/);
      return '{"reply": false, "category": "referenced", "reason": "announcement"}';
    },
  });
  assert.deepEqual([skip.reply, skip.category], [false, "referenced"]);

  const ask = await classifyStaffMention({ text: "@Botley how do I add a level?", generate: async () => '{"reply": true, "category": "question", "reason": "asks"}' });
  assert.deepEqual([ask.reply, ask.category], [true, "addressed"]);

  const failed = await classifyStaffMention({ text: "@Botley hi", generate: async () => "not json" });
  assert.deepEqual([failed.reply, failed.category], [true, "error"]);
});

test("a stalled classifier times out: ambient reports an error, staff mention fails open, and the call is aborted", async () => {
  let signal = null;
  const stall = async ({ abortSignal }) => {
    signal = abortSignal;
    return new Promise(() => {});
  };
  const ambient = await classifyAmbientMessage({ question: { text: "How do I add a level?" }, timeoutMs: 20, generate: stall });
  assert.deepEqual([ambient.reply, ambient.category], [false, "error"]);
  assert.match(ambient.reason, /timed out after 20ms/);
  assert.equal(signal.aborted, true);

  const mention = await classifyStaffMention({ text: "@Botley hi", timeoutMs: 20, generate: stall });
  assert.deepEqual([mention.reply, mention.category], [true, "error"]);
});

test("the default ambient prompt names no specific platform", () => {
  const plain = buildAmbientSystemPrompt({ assistantName: "Botley", product: "Acme Widgets" });
  assert.doesNotMatch(plain, /WordPress/);
  assert.match(plain, /platform, payment, or email setup it runs on/);
  assert.match(buildAmbientSystemPrompt({ extraGuidance: "WordPress hosting questions count as question." }), /WordPress hosting questions count/);
});

test("the ambient prompt forbids replying because of an earlier message from the same author", () => {
  const prompt = buildAmbientSystemPrompt({ assistantName: "Botley", product: "Acme Widgets" });
  assert.match(prompt, /Earlier messages from the same author are background context only/);
  assert.match(prompt, /Never return reply: true because of an earlier message when the message under review is not itself a question, troubleshooting report, or bug report/);
});

test("groupBursts ignores Ember join lines and huddle cards so they never head a group", () => {
  const base = Date.parse("2026-12-18T10:30:06Z");
  const messages = [
    { user: "UA", ts: ts(base), text: "joined the room", subtype: "channel_join" },
    { user: "UA", ts: ts(base + 60_000), text: "Huddle started", subtype: "huddle" },
    { user: "UA", ts: ts(base + 133_000), text: "How do I connect Stripe?" },
  ];
  const groups = groupBursts(messages, 10 * 60_000);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].head.text, "How do I connect Stripe?");
  assert.equal(groups[0].messages.length, 1);
});

test("SlackAmbientResponder gives up on a message after max_classifier_failures errors spanning the give-up window", async () => {
  const dbPath = path.join(mkdtempSync(path.join(tmpdir(), "ambient-fail-")), "messages.db");
  let nowMs = Date.parse("2026-05-01T13:00:00Z");
  const asked = Date.parse("2026-05-01T12:00:00Z");
  const client = {
    conversations: {
      list: async () => ({ channels: [{ id: "CHELP", name: "help", is_member: true }] }),
      history: async () => ({ messages: [{ user: "UMEM", ts: ts(asked), text: "How do I add a level?" }] }),
      replies: async ({ ts: parent }) => ({ messages: [{ user: "UMEM", ts: parent }] }),
    },
    users: { info: async () => ({ user: { id: "UMEM", real_name: "Member", profile: { email: "member@example.org" } } }) },
  };
  let calls = 0;
  const warnings = [];
  const logs = [];
  const responder = new SlackAmbientResponder({
    deployment: deployment({ max_classifier_failures: 2, classifier_give_up_minutes: 10 }, dbPath),
    workspace: "acme",
    client,
    botUserId: "UBOT",
    logger: { log: (line) => logs.push(line), warn: (line) => warnings.push(line) },
    now: () => nowMs,
    classify: async () => {
      calls += 1;
      return { reply: false, category: "error", reason: "classifier failed: down" };
    },
    onReply: async () => assert.fail("must not reply"),
  });

  await responder.sweep();
  assert.equal(getAmbientDecision({ dbPath, workspace: "acme", channelId: "CHELP", messageTs: ts(asked) }), null);
  // Enough failures, but a short outage: keep retrying.
  nowMs += 2 * 60_000;
  await responder.sweep();
  assert.equal(getAmbientDecision({ dbPath, workspace: "acme", channelId: "CHELP", messageTs: ts(asked) }), null);
  assert.equal(responder.failures.get(`CHELP:${ts(asked)}`).count, 2);
  nowMs += 9 * 60_000;
  await responder.sweep();
  await responder.sweep();

  assert.equal(calls, 3);
  const decision = getAmbientDecision({ dbPath, workspace: "acme", channelId: "CHELP", messageTs: ts(asked) });
  assert.deepEqual([decision.decision, decision.category], ["skip", "classifier_error"]);
  assert.match(decision.reason, /gave up after 3 failures: classifier failed: down/);
  assert.equal(responder.failures.size, 0);
  assert.match(warnings.at(-1), /failures=3/);
  assert.ok(logs.some((line) => /\[ambient\] skip .*category=classifier_error/.test(line)));
});

test("a success clears the failure count, and failure counts age out with max_age_hours", async () => {
  const dbPath = path.join(mkdtempSync(path.join(tmpdir(), "ambient-recover-")), "messages.db");
  let nowMs = Date.parse("2026-05-01T13:00:00Z");
  const asked = Date.parse("2026-05-01T12:00:00Z");
  const client = {
    conversations: {
      list: async () => ({ channels: [{ id: "CHELP", name: "help", is_member: true }] }),
      history: async () => ({ messages: [{ user: "UMEM", ts: ts(asked), text: "How do I add a level?" }] }),
      replies: async ({ ts: parent }) => ({ messages: [{ user: "UMEM", ts: parent }] }),
    },
    users: { info: async () => ({ user: { id: "UMEM", real_name: "Member", profile: { email: "member@example.org" } } }) },
  };
  const verdicts = [{ category: "error", reason: "x" }, { reply: false, category: "social", reason: "thanks" }];
  const responder = new SlackAmbientResponder({
    deployment: deployment({ max_classifier_failures: 2 }, dbPath),
    workspace: "acme",
    client,
    botUserId: "UBOT",
    logger: { log() {}, warn() {} },
    now: () => nowMs,
    classify: async () => verdicts.shift(),
    onReply: async () => {},
  });
  await responder.sweep();
  assert.equal(responder.failures.size, 1);
  await responder.sweep();
  assert.equal(responder.failures.size, 0);
  assert.equal(getAmbientDecision({ dbPath, workspace: "acme", channelId: "CHELP", messageTs: ts(asked) }).category, "social");

  responder.failures.set(`CHELP:${ts(asked)}`, { count: 1, tsMs: asked });
  nowMs = asked + 13 * HOUR;
  await responder.sweep();
  assert.equal(responder.failures.size, 0);
});

test("a classifier that throws synchronously leaves no unhandled rejection behind", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const verdict = await classifyAmbientMessage({
      question: { text: "How do I add a level?" },
      timeoutMs: 20,
      generate: () => { throw new Error("Missing GOOGLE_AI_API_KEY"); },
    });
    assert.deepEqual([verdict.category, verdict.reason], ["error", "classifier failed: Missing GOOGLE_AI_API_KEY"]);
    const mention = await classifyStaffMention({ text: "@Botley hi", timeoutMs: 20, generate: () => { throw new Error("no key"); } });
    assert.equal(mention.reply, true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("quiet_wait_minutes resolves per channel, inherits, and can be turned off", () => {
  const config = resolveAmbientConfig(deployment({
    quiet_wait_minutes: 2,
    channels: ["help", { name: "dev", quiet_wait_minutes: 0 }, { name: "bot-testing", quiet_wait_minutes: false }],
  }), "acme");
  assert.deepEqual(config.channels.map((c) => c.quietWaitMs), [120_000, 0, null]);
  assert.equal(config.staffActiveMs, 2 * HOUR);
  const off = resolveAmbientConfig(deployment({ staff_active_minutes: 45 }), "acme");
  assert.equal(off.channels[0].quietWaitMs, null);
  assert.equal(off.staffActiveMs, 45 * 60_000);
});

test("gateAmbientGroup uses the quiet wait only when no staff are active", () => {
  const config = resolveAmbientConfig(deployment(), "acme");
  const askedMs = Date.parse("2026-05-01T12:00:00Z");
  const group = { head: { user: "UMEM", ts: ts(askedMs) }, messages: [{ user: "UMEM", ts: ts(askedMs) }] };
  const gate = (extra) => gateAmbientGroup({ group, people: {}, config, nowMs: askedMs + 3 * 60_000, quietWaitMs: 2 * 60_000, ...extra });
  assert.deepEqual(gate({ staffActive: false }), { action: "classify", reason: "unanswered_quiet" });
  assert.equal(gate({ staffActive: true }).action, "wait");
  assert.equal(gate({ staffActive: false, quietWaitMs: null }).action, "wait");
  assert.equal(gate({ staffActive: false, nowMs: askedMs + 60_000 }).action, "wait");
});

test("isChannelStaffActive sees recent staff posts, thread replies, and Slack reply_users", async () => {
  const config = resolveAmbientConfig(deployment(), "acme");
  const nowMs = Date.parse("2026-05-01T12:00:00Z");
  const people = { UPAT: { userId: "UPAT" }, UMEM: { userId: "UMEM" } };
  const personOf = async (id) => people[id] || { userId: id };
  const active = (opts) => isChannelStaffActive({ config, personOf, nowMs, ...opts });
  assert.equal(await active({ messages: [{ user: "UMEM", ts: ts(nowMs - 60_000) }] }), false);
  assert.equal(await active({ messages: [{ user: "UPAT", ts: ts(nowMs - 90 * 60_000) }] }), true);
  assert.equal(await active({ messages: [{ user: "UPAT", ts: ts(nowMs - 3 * HOUR) }] }), false);
  assert.equal(await active({ replies: [{ user: "UPAT", ts: ts(nowMs - 10 * 60_000) }] }), true);
  assert.equal(await active({ messages: [{ user: "UPAT", bot_id: "B1", ts: ts(nowMs - 60_000) }] }), false);
  assert.equal(await active({ messages: [{ user: "UPAT", subtype: "channel_join", ts: ts(nowMs - 60_000) }] }), false);
  assert.equal(await active({ messages: [{ user: "UPAT", ts: ts(nowMs - 60_000) }], exclude: new Set([ts(nowMs - 60_000)]) }), false);
  // reply_users only triggers a thread read; the real reply times decide.
  const parent = { user: "UMEM", ts: ts(nowMs - 5 * HOUR), reply_users: ["UPAT", "UMEM"], latest_reply: ts(nowMs - 5 * 60_000) };
  const thread = (staffAgoMs) => async () => [{ user: "UMEM", ts: parent.ts }, { user: "UPAT", ts: ts(nowMs - staffAgoMs) }, { user: "UMEM", ts: ts(nowMs - 5 * 60_000) }];
  assert.equal(await active({ messages: [parent] }), false);
  assert.equal(await active({ messages: [parent], fetchReplies: thread(4 * HOUR) }), false);
  assert.equal(await active({ messages: [parent], fetchReplies: thread(30 * 60_000) }), true);
  // A failed lookup counts as staff (the longer wait) and doesn't throw.
  const failing = async (id) => { if (id === "UGONE") throw new Error("user_not_found"); return people[id] || { userId: id }; };
  assert.equal(await isChannelStaffActive({ config, personOf: failing, nowMs, logger: { warn() {} }, messages: [{ user: "UGONE", ts: ts(nowMs - 60_000) }] }), true);
  // Past the thread-read cap the channel counts as active; a failed read does too.
  const bumped = (i) => ({ user: "UMEM", ts: ts(nowMs - 5 * HOUR - i * 1000), reply_users: ["UPAT"], latest_reply: ts(nowMs - 60_000) });
  let reads = 0;
  const oldStaffThread = async () => { reads += 1; return [{ user: "UPAT", ts: ts(nowMs - 4 * HOUR) }]; };
  assert.equal(await active({ messages: [1, 2, 3].map(bumped), fetchReplies: oldStaffThread, maxThreadReads: 5 }), false);
  assert.equal(reads, 3);
  assert.equal(await active({ messages: [1, 2, 3, 4, 5, 6].map(bumped), fetchReplies: oldStaffThread, maxThreadReads: 5, logger: { warn() {} } }), true);
  assert.equal(await active({ messages: [bumped(1)], fetchReplies: async () => { throw new Error("ratelimited"); }, logger: { warn() {} } }), true);
});

test("SlackAmbientResponder answers fast in a quiet channel and waits when staff posted recently", async () => {
  const run = async (historyExtra) => {
    const dbPath = path.join(mkdtempSync(path.join(tmpdir(), "ambient-quiet-")), "messages.db");
    const asked = Date.parse("2026-05-01T12:00:00Z");
    const nowMs = asked + 3 * 60_000;
    const users = {
      UMEM: { id: "UMEM", real_name: "Member", profile: { email: "member@example.org" } },
      UPAT: { id: "UPAT", real_name: "Pat", profile: { email: "pat@example.com" } },
    };
    const client = {
      conversations: {
        list: async () => ({ channels: [{ id: "CHELP", name: "help", is_member: true }] }),
        history: async () => ({ messages: [...historyExtra(asked), { user: "UMEM", ts: ts(asked), text: "How do I add a level?" }] }),
        replies: async () => ({ messages: [] }),
      },
      users: { info: async ({ user }) => ({ user: users[user] }) },
    };
    const replied = [];
    const responder = new SlackAmbientResponder({
      deployment: deployment({ quiet_wait_minutes: 2 }, dbPath),
      workspace: "acme",
      client,
      botUserId: "UBOT",
      logger: { log() {}, warn() {} },
      now: () => nowMs,
      classify: async () => ({ reply: true, category: "question", reason: "setup" }),
      onReply: async (payload) => replied.push(payload),
    });
    await responder.sweep();
    return replied.length;
  };
  assert.equal(await run(() => []), 1);
  assert.equal(await run((asked) => [{ user: "UPAT", ts: ts(asked - HOUR), text: "Morning all" }]), 0);
  assert.equal(await run((asked) => [{ user: "UPAT", ts: ts(asked - 3 * HOUR), text: "Morning all" }]), 1);
});

test("undecidedRemainder starts a new question with messages posted after a decision", () => {
  const base = Date.parse("2026-05-01T12:00:00Z");
  const m = (offsetMin) => ({ user: "UMEM", ts: ts(base + offsetMin * 60_000) });
  const group = { head: m(0), messages: [m(0), m(1), m(5), m(7)] };
  const sqlite = (offsetMin) => new Date(base + offsetMin * 60_000).toISOString().replace("T", " ").slice(0, 19);
  const decisions = new Map();
  const decisionOf = (messageTs) => decisions.get(messageTs) || null;
  assert.equal(undecidedRemainder(group, decisionOf), group);
  decisions.set(m(0).ts, { decided_at: sqlite(3), quiet: 0 });
  assert.equal(undecidedRemainder(group, decisionOf), null, "a non-quiet decision closes the whole burst");
  decisions.set(m(0).ts, { decided_at: sqlite(3), quiet: 1 });
  assert.deepEqual(undecidedRemainder(group, decisionOf).messages.map((x) => x.ts), [m(5).ts, m(7).ts]);
  decisions.set(m(5).ts, { decided_at: sqlite(8), quiet: 1 });
  assert.equal(undecidedRemainder(group, decisionOf), null);
  decisions.set(m(5).ts, { decided_at: sqlite(6), quiet: 1 });
  assert.deepEqual(undecidedRemainder(group, decisionOf).messages.map((x) => x.ts), [m(7).ts]);
  assert.equal(undecidedRemainder(group, () => ({ decided_at: "garbage", quiet: 1 })), null);
  // last_ts wins over decided_at: a message posted before the decision was stored but not covered by it still counts.
  decisions.clear();
  decisions.set(m(0).ts, { decided_at: sqlite(9), quiet: 1, last_ts: m(1).ts });
  assert.deepEqual(undecidedRemainder(group, decisionOf).messages.map((x) => x.ts), [m(5).ts, m(7).ts]);
});

test("a follow-up posted after a quiet decision is judged as its own question", async () => {
  const dbPath = path.join(mkdtempSync(path.join(tmpdir(), "ambient-burst-")), "messages.db");
  const asked = Date.parse("2026-05-01T12:00:00Z");
  let nowMs = asked + 3 * 60_000;
  const messages = [{ user: "UMEM", ts: ts(asked), text: "How do I add a level?" }];
  const client = {
    conversations: {
      list: async () => ({ channels: [{ id: "CHELP", name: "help", is_member: true }] }),
      history: async () => ({ messages: [...messages] }),
      replies: async () => ({ messages: [] }),
    },
    users: { info: async ({ user }) => ({ user: { id: user, real_name: "Member", profile: { email: "member@example.org" } } }) },
  };
  const classified = [];
  const responder = new SlackAmbientResponder({
    deployment: deployment({ quiet_wait_minutes: 2 }, dbPath),
    workspace: "acme",
    client,
    botUserId: "UBOT",
    logger: { log() {}, warn() {} },
    now: () => nowMs,
    classify: async (input) => { classified.push(input.question.text); return { reply: true, category: "question", reason: "x" }; },
    onReply: async () => {},
  });
  await responder.sweep();
  // Same burst, posted after the first question was classified.
  messages.push({ user: "UMEM", ts: ts(asked + 4 * 60_000), text: "Also, can it be free?" });
  nowMs = asked + 7 * 60_000;
  await responder.sweep();
  assert.deepEqual(classified, ["How do I add a level?", "Also, can it be free?"]);
});

test("in a channel without a quiet wait, a follow-up after a staff reply is never classified", async () => {
  const dbPath = path.join(mkdtempSync(path.join(tmpdir(), "ambient-plain-")), "messages.db");
  const asked = Date.now() - 2 * 60_000;
  let nowMs = Date.now();
  const messages = [{ user: "UMEM", ts: ts(asked), text: "Checkout is broken", reply_count: 1 }];
  const client = {
    conversations: {
      list: async () => ({ channels: [{ id: "CHELP", name: "help", is_member: true }] }),
      history: async () => ({ messages: [...messages] }),
      replies: async ({ ts: parent }) => ({ messages: parent === ts(asked) ? [{ user: "UMEM", ts: parent }, { user: "UPAT", ts: ts(asked + 30_000), text: "Looking" }] : [] }),
    },
    users: { info: async ({ user }) => ({ user: { id: user, real_name: user, profile: { email: null } } }) },
  };
  const classified = [];
  const responder = new SlackAmbientResponder({
    deployment: deployment({}, dbPath),
    workspace: "acme",
    client,
    botUserId: "UBOT",
    logger: { log() {}, warn() {} },
    now: () => nowMs,
    classify: async (input) => { classified.push(input.question.text); return { reply: true, category: "question", reason: "x" }; },
    onReply: async () => {},
  });
  await responder.sweep();
  assert.equal(getAmbientDecision({ dbPath, workspace: "acme", channelId: "CHELP", messageTs: ts(asked) })?.category, "staff_replied");
  messages.push({ user: "UMEM", ts: ts(Date.now() + 1500), text: "tried that, still broken" });
  nowMs = Date.now() + 40 * 60_000;
  await responder.sweep();
  assert.deepEqual(classified, []);
});
