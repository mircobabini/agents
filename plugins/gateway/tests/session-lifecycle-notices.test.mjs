import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { BridgeBindingStore } from "../src/session-bridge/binding-store.mjs";
import {
  BindingLifecycleCoordinator,
  BindingLifecycleNoticeError,
  BindingLifecycleNoticePump,
  BindingLifecycleNoticeStore,
  slackThreadDeepLink,
} from "../src/session-bridge/lifecycle-notices.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const nativeA = { serverId: "server-a", terminalId: "terminal-a", nativeSessionId: "session-a" };
const nativeB = { serverId: "server-a", terminalId: "terminal-b", nativeSessionId: "session-b" };
const threadA = { workspaceId: "TACME1", channelId: "DTHREAD1", threadTs: "1700000000.000001" };
const threadB = { workspaceId: "TACME1", channelId: "DTHREAD1", threadTs: "1700000000.000002" };

function fixture() {
  const db = new Database(":memory:");
  let bindingId = 0;
  let noticeId = 0;
  const bindings = new BridgeBindingStore(db, { idFactory: () => `binding-${++bindingId}` });
  const notices = new BindingLifecycleNoticeStore(db, { idFactory: () => `notice-${++noticeId}` });
  const lifecycle = new BindingLifecycleCoordinator(bindings, notices);
  return { db, bindings, notices, lifecycle };
}

test("reattach atomically queues one fixed closing notice for the displaced native old thread", () => {
  const state = fixture();
  const oldNative = state.lifecycle.attach({ native: nativeA, slack: threadA, actorUserId: "UADMIN1" }).binding;
  state.lifecycle.attach({ native: nativeB, slack: threadB, actorUserId: "UADMIN1" });
  const moved = state.lifecycle.attach({ native: nativeA, slack: threadB, actorUserId: "UADMIN1" });

  assert.equal(moved.displaced.length, 2, "native and destination-thread conflicts are displaced");
  assert.equal(moved.lifecycleNotices.length, 1, "the destination thread is never sent a closing notice");
  const notice = moved.lifecycleNotices[0];
  assert.equal(notice.displacedBindingId, oldNative.id);
  assert.deepEqual(notice.thread, threadA);
  assert.equal(notice.message.mrkdwn, false);
  assert.equal(notice.message.blocks[0].text.type, "plain_text");
  assert.match(notice.message.text, new RegExp(slackThreadDeepLink(threadB).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  state.db.close();
});

test("notice insertion failure rolls back displacement and the new binding", () => {
  const state = fixture();
  const first = state.lifecycle.attach({ native: nativeA, slack: threadA, actorUserId: "UADMIN1" }).binding;
  state.db.exec(`CREATE TRIGGER reject_notice BEFORE INSERT ON bridge_binding_lifecycle_notices
    BEGIN SELECT RAISE(ABORT, 'synthetic notice failure'); END`);
  assert.throws(() => state.lifecycle.attach({ native: nativeA, slack: threadB, actorUserId: "UADMIN1" }), /synthetic notice failure/);
  assert.equal(state.bindings.getByNative({ native: nativeA }).id, first.id);
  assert.equal(state.bindings.getByThread({ slack: threadB }), null);
  state.db.close();
});

test("same-thread reattach creates no closing notice", () => {
  const state = fixture();
  state.lifecycle.attach({ native: nativeA, slack: threadA, actorUserId: "UADMIN1" });
  const result = state.lifecycle.attach({ native: nativeA, slack: threadA, actorUserId: "UADMIN1" });
  assert.equal(result.lifecycleNotices.length, 0);
  assert.equal(state.notices.claimNext(), null);
  state.db.close();
});

test("pump is old-thread scoped and records successful post exactly once", async () => {
  const state = fixture();
  state.lifecycle.attach({ native: nativeA, slack: threadA, actorUserId: "UADMIN1" });
  state.lifecycle.attach({ native: nativeA, slack: threadB, actorUserId: "UADMIN1" });
  const calls = [];
  const pump = new BindingLifecycleNoticePump({ store: state.notices, ioFactory: async (thread) => {
    calls.push({ kind: "factory", thread });
    return { async postMessage(message) { calls.push({ kind: "post", message }); return { ts: "1700000001.000001" }; } };
  } });
  await Promise.all([pump.pollNow(), pump.pollNow()]);
  assert.deepEqual(calls[0], { kind: "factory", thread: threadA });
  assert.equal(calls.filter((call) => call.kind === "post").length, 1);
  assert.equal(state.notices.get({ noticeId: "notice-1" }).state, "posted");
  assert.equal(state.notices.get({ noticeId: "notice-1" }).slackMessageTs, "1700000001.000001");
  state.db.close();
});

test("ambiguous posting becomes durable uncertain and is never blindly retried", async () => {
  const state = fixture();
  state.lifecycle.attach({ native: nativeA, slack: threadA, actorUserId: "UADMIN1" });
  state.lifecycle.attach({ native: nativeA, slack: threadB, actorUserId: "UADMIN1" });
  let attempts = 0;
  const pump = new BindingLifecycleNoticePump({ store: state.notices, logger: { warn() {} }, ioFactory: async () => ({
    async postMessage() { attempts += 1; throw new Error("connection closed after send"); },
  }) });
  await pump.pollNow();
  await pump.pollNow();
  assert.equal(attempts, 1);
  assert.equal(state.notices.get({ noticeId: "notice-1" }).state, "uncertain");
  assert.equal(state.notices.get({ noticeId: "notice-1" }).uncertaintyReason, "post_outcome_unknown");
  state.db.close();
});

test("markPosted only accepts a Slack or Android message id and finishing is idempotent", () => {
  const state = fixture();
  state.lifecycle.attach({ native: nativeA, slack: threadA, actorUserId: "UADMIN1" });
  state.lifecycle.attach({ native: nativeA, slack: threadB, actorUserId: "UADMIN1" });
  const notice = state.notices.claimNext();
  assert.throws(() => state.notices.markPosted({ noticeId: notice.id, slackMessageTs: "not-a-ts" }),
    (error) => error instanceof BindingLifecycleNoticeError && error.code === "INVALID_SLACK_RESPONSE");
  assert.equal(state.notices.get({ noticeId: notice.id }).state, "claimed");
  assert.equal(state.notices.markPosted({ noticeId: notice.id, slackMessageTs: "m_abcdef123" }).state, "posted");
  assert.equal(state.notices.markPosted({ noticeId: notice.id, slackMessageTs: "m_abcdef123" }).state, "posted");
  assert.throws(() => state.notices.markUncertain({ noticeId: notice.id }),
    (error) => error instanceof BindingLifecycleNoticeError && error.code === "INVALID_NOTICE_STATE");
  state.db.close();
});

test("a post that returns no message timestamp is recorded uncertain", async () => {
  const state = fixture();
  state.lifecycle.attach({ native: nativeA, slack: threadA, actorUserId: "UADMIN1" });
  state.lifecycle.attach({ native: nativeA, slack: threadB, actorUserId: "UADMIN1" });
  const pump = new BindingLifecycleNoticePump({ store: state.notices, logger: { warn() {} },
    ioFactory: async () => ({ async postMessage() { return { ok: true }; } }) });
  await pump.pollNow();
  assert.equal(state.notices.get({ noticeId: "notice-1" }).state, "uncertain");
  state.db.close();
});
