import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { BridgeBindingStore } from "../src/session-bridge/binding-store.mjs";
import { QueueOutcomeNoticePump, QueueOutcomeNoticeStore } from "../src/session-bridge/queue-outcome-notices.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const native = { serverId: "server-a", terminalId: "terminal-a", nativeSessionId: "session-a" };
const thread = { workspaceId: "TACME1", channelId: "DTHREAD1", threadTs: "1700000000.000001" };

function fixture() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE bridge_herdr_inputs (
    id TEXT PRIMARY KEY, native_key TEXT NOT NULL, text TEXT NOT NULL,
    state TEXT NOT NULL, created_at INTEGER NOT NULL, input_message_id TEXT
  )`);
  let id = 0;
  const bindings = new BridgeBindingStore(db, { idFactory: () => `binding-${++id}` });
  const binding = bindings.attach({ native, slack: thread, actorUserId: "UADMIN1" }).binding;
  const store = new QueueOutcomeNoticeStore(db, { idFactory: () => `notice-${++id}` });
  return { db, bindings, binding, store };
}

function addInput(state, { id, inputState, receiptState = "delivered" }) {
  const claim = state.bindings.claimInbound({ slackMessage: { ...thread, messageTs: id },
    bindingId: state.binding.id, bindingRevision: state.binding.revision }).claim;
  if (receiptState === "delivered") state.bindings.markDelivered({ claimId: claim.id,
    bindingId: state.binding.id, bindingRevision: state.binding.revision });
  else if (receiptState === "uncertain") state.bindings.markUncertain({ claimId: claim.id,
    bindingId: state.binding.id, bindingRevision: state.binding.revision });
  state.db.prepare(`INSERT INTO bridge_herdr_inputs (id,native_key,text,state,created_at)
    VALUES (?, 'native', ?, ?, 1)`).run(claim.id, `private prompt ${id}`, inputState);
  return claim.id;
}

test("startup marks crash-orphan dispatching uncertain once and queues a text-free notice", () => {
  const state = fixture();
  const inputId = addInput(state, { id: "1700000001.000001", inputState: "dispatching" });
  const result = state.store.reconcileStartup();
  assert.equal(result.dispatchingUncertain, 1);
  assert.equal(result.noticesEnqueued, 1);
  assert.equal(state.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id = ?").get(inputId).state, "uncertain");
  const notice = state.store.claimNext();
  assert.equal(notice.outcome, "dispatch_unconfirmed");
  assert.deepEqual(notice.thread, thread);
  assert.doesNotMatch(JSON.stringify(notice), /private prompt/);

  state.db.prepare("INSERT INTO bridge_herdr_inputs VALUES ('later', 'native', 'private', 'dispatching', 2, NULL)").run();
  assert.equal(state.store.reconcileStartup().alreadyReconciled, true);
  assert.equal(state.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id = 'later'").get().state, "dispatching");
  state.db.close();
});

test("recurring reconciliation never mistakes live dispatching input for a crash orphan", () => {
  const state = fixture();
  addInput(state, { id: "1700000001.000002", inputState: "dispatching" });
  const result = state.store.reconcile();
  assert.equal(result.noticesEnqueued, 0);
  assert.equal(state.store.claimNext(), null);
  state.db.close();
});

test("ended binding cancels orphan queued work and reports its original DM thread", () => {
  const state = fixture();
  const inputId = addInput(state, { id: "1700000001.000003", inputState: "queued" });
  state.bindings.detach({ bindingId: state.binding.id, revision: state.binding.revision });
  const result = state.store.reconcile();
  assert.equal(result.orphanQueuedCanceled, 1);
  assert.equal(state.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id = ?").get(inputId).state, "canceled");
  const notice = state.store.claimNext();
  assert.equal(notice.outcome, "canceled");
  assert.deepEqual(notice.thread, thread);
  assert.equal(notice.message.blocks[0].text.type, "plain_text");
  state.db.close();
});

test("direct dispatch uncertainty is excluded to avoid duplicate service notices", () => {
  const state = fixture();
  addInput(state, { id: "1700000001.000004", inputState: "uncertain", receiptState: "uncertain" });
  assert.equal(state.store.reconcile().noticesEnqueued, 0);
  assert.equal(state.store.claimNext(), null);
  state.db.close();
});

test("pump posts once and never retries an ambiguous outcome", async () => {
  const state = fixture();
  addInput(state, { id: "1700000001.000005", inputState: "rejected" });
  let attempts = 0;
  const pump = new QueueOutcomeNoticePump({ store: state.store, logger: { warn() {} }, ioFactory: async (target) => {
    assert.deepEqual(target, thread);
    return { async postMessage(message) {
      attempts += 1;
      assert.doesNotMatch(JSON.stringify(message), /private prompt/);
      throw new Error("socket closed after send");
    } };
  } });
  await Promise.all([pump.pollNow(), pump.pollNow()]);
  await pump.pollNow();
  assert.equal(attempts, 1);
  const row = state.db.prepare("SELECT state, uncertainty_reason FROM bridge_queue_outcome_notices").get();
  assert.deepEqual(row, { state: "uncertain", uncertainty_reason: "post_outcome_unknown" });
  state.db.close();
});

test("pump requires a reconciling store and posts reconciled notices", async () => {
  const state = fixture();
  assert.throws(() => new QueueOutcomeNoticePump({ store: { claimNext() {}, markPosted() {}, markUncertain() {} }, ioFactory: async () => ({}) }),
    /store is required/);
  addInput(state, { id: "1700000001.000006", inputState: "rejected" });
  const pump = new QueueOutcomeNoticePump({ store: state.store, ioFactory: async () => ({
    async postMessage() { return "1700000002.000001"; },
  }) });
  await pump.pollNow();
  const row = state.db.prepare("SELECT state, slack_message_ts FROM bridge_queue_outcome_notices").get();
  assert.deepEqual(row, { state: "posted", slack_message_ts: "1700000002.000001" });
  state.db.close();
});
