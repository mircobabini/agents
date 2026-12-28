import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

import { BridgeBindingStore } from "../src/session-bridge/binding-store.mjs";
import { BridgeOutputError, BridgeOutputStore } from "../src/session-bridge/output-store.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const native = { serverId: "server-a", terminalId: "terminal-a", nativeSessionId: "session-a" };
const slack = { workspaceId: "workspace-a", channelId: "channel-a", threadTs: "100.1" };

function fixture(db, options = {}) {
  let sequence = 0;
  let deliverySequence = 0;
  const bindings = new BridgeBindingStore(db, { idFactory: () => `binding-${++sequence}` });
  const binding = bindings.attach({ native, slack, actorUserId: "owner-a" }).binding;
  const outputs = new BridgeOutputStore(db, {
    now: () => `2026-09-06T14:00:${String(sequence++).padStart(2, "0")}.000Z`,
    idFactory: () => `delivery-${++deliverySequence}`,
    ...options,
  });
  return { bindings, binding, outputs };
}

test("a whole poll batch commits commentary and final before advancing its cursor", () => {
  const db = new Database(":memory:");
  const { binding, outputs } = fixture(db);
  const args = {
    native,
    expectedCursor: null,
    cursor: { inode: 4, offset: 900 },
    events: [
      { nativeEventId: "line-9-commentary", event: { type: "commentary", text: "working" } },
      { nativeEventId: "line-9-final", event: { type: "final", text: "done" } },
    ],
    bindingId: binding.id,
    bindingRevision: binding.revision,
  };
  const result = outputs.enqueueBatchAndAdvance(args);
  assert.equal(result.enqueuedCount, 2);
  assert.deepEqual(result.deliveries.map((item) => item.event.type), ["commentary", "final"]);
  assert.deepEqual(outputs.getCursor({ native }), args.cursor);

  const retry = outputs.enqueueBatchAndAdvance(args);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.enqueuedCount, 0);
  assert.deepEqual(retry.deliveries.map((item) => item.id), result.deliveries.map((item) => item.id));
  db.close();
});

test("empty poll batches advance the cursor and enforce compare-and-swap", () => {
  const db = new Database(":memory:");
  const { binding, outputs } = fixture(db);
  const base = { native, events: [], bindingId: binding.id, bindingRevision: binding.revision };
  const advanced = outputs.enqueueBatchAndAdvance({ ...base, expectedCursor: null, cursor: { offset: 10 } });
  assert.equal(advanced.enqueuedCount, 0);
  assert.deepEqual(outputs.getCursor({ native }), { offset: 10 });
  assert.equal(outputs.enqueueBatchAndAdvance({ ...base, expectedCursor: null, cursor: { offset: 10 } }).duplicate, true);
  assert.throws(
    () => outputs.enqueueBatchAndAdvance({ ...base, expectedCursor: null, cursor: { offset: 11 } }),
    (error) => error instanceof BridgeOutputError && error.code === "STALE_CURSOR",
  );
  assert.deepEqual(outputs.getCursor({ native }), { offset: 10 });
  db.close();
});

test("a malformed or conflicting event rolls back the entire poll batch", () => {
  const db = new Database(":memory:");
  const { binding, outputs } = fixture(db);
  const base = { native, bindingId: binding.id, bindingRevision: binding.revision };
  assert.throws(() => outputs.enqueueBatchAndAdvance({
    ...base,
    expectedCursor: null,
    cursor: 1,
    events: [
      { nativeEventId: "valid-before-malformed", event: { type: "commentary" } },
      { nativeEventId: "malformed", event: { value: undefined } },
    ],
  }), (error) => error instanceof BridgeOutputError && error.code === "INVALID_JSON");
  assert.equal(outputs.getCursor({ native }), null);
  assert.equal(db.prepare("SELECT count(*) AS count FROM bridge_native_output_deliveries").get().count, 0);

  outputs.enqueueBatchAndAdvance({ ...base, expectedCursor: null, cursor: 1,
    events: [{ nativeEventId: "existing", event: { text: "original" } }] });
  assert.throws(() => outputs.enqueueBatchAndAdvance({
    ...base,
    expectedCursor: 1,
    cursor: 2,
    events: [
      { nativeEventId: "would-have-been-new", event: { text: "new" } },
      { nativeEventId: "existing", event: { text: "conflict" } },
    ],
  }), (error) => error instanceof BridgeOutputError && error.code === "EVENT_CONFLICT");
  assert.equal(outputs.getCursor({ native }), 1);
  assert.equal(db.prepare("SELECT count(*) AS count FROM bridge_native_output_deliveries").get().count, 1);
  db.close();
});

test("enqueue and cursor advance are atomic and duplicate events are idempotent", () => {
  const db = new Database(":memory:");
  const { binding, outputs } = fixture(db);
  const args = { native, expectedCursor: null, cursor: { offset: 7 }, event: { type: "final", text: "done" },
    nativeEventId: "event-7", bindingId: binding.id, bindingRevision: binding.revision };
  const first = outputs.enqueueAndAdvance(args);
  assert.equal(first.enqueued, true);
  assert.deepEqual(outputs.getCursor({ native }), { offset: 7 });
  assert.equal(outputs.enqueueAndAdvance(args).duplicate, true);
  assert.throws(() => outputs.enqueueAndAdvance({ ...args, event: { type: "final", text: "changed" } }),
    (error) => error instanceof BridgeOutputError && error.code === "EVENT_CONFLICT");

  db.exec(`CREATE TRIGGER reject_output BEFORE INSERT ON bridge_native_output_deliveries
    WHEN NEW.native_event_id = 'event-reject' BEGIN SELECT RAISE(ABORT, 'synthetic'); END`);
  assert.throws(() => outputs.enqueueAndAdvance({ ...args, expectedCursor: { offset: 7 },
    nativeEventId: "event-reject", cursor: { offset: 8 } }));
  assert.deepEqual(outputs.getCursor({ native }), { offset: 7 });
  db.close();
});

test("JSON values are strictly validated and byte bounded", () => {
  const db = new Database(":memory:");
  const { binding, outputs } = fixture(db, { maxCursorBytes: 20, maxEventBytes: 40 });
  const base = { native, expectedCursor: null, nativeEventId: "event",
    bindingId: binding.id, bindingRevision: binding.revision };
  assert.throws(() => outputs.enqueueAndAdvance({ ...base, cursor: { offset: "x".repeat(30) }, event: {} }),
    (error) => error.code === "VALUE_TOO_LARGE");
  assert.throws(() => outputs.enqueueAndAdvance({ ...base, cursor: {}, event: { value: Infinity } }),
    (error) => error.code === "INVALID_JSON");
  db.close();
});

test("claimed output survives reopen and is never blindly retried", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "bridge-output-"));
  const filename = path.join(directory, "store.sqlite");
  let db = new Database(filename);
  let state = fixture(db);
  state.outputs.enqueueAndAdvance({ native, expectedCursor: null, cursor: "opaque-1",
    event: { type: "commentary", text: "hello" },
    nativeEventId: "event-1", bindingId: state.binding.id, bindingRevision: state.binding.revision });
  const claimed = state.outputs.claimNext({ bindingId: state.binding.id, bindingRevision: state.binding.revision });
  db.close();

  db = new Database(filename);
  const reopened = new BridgeOutputStore(db);
  assert.equal(reopened.getDelivery({ deliveryId: claimed.id }).state, "claimed");
  assert.equal(reopened.claimNext({ bindingId: state.binding.id, bindingRevision: state.binding.revision }), null);
  const uncertain = reopened.markUncertain({ deliveryId: claimed.id, bindingId: state.binding.id,
    bindingRevision: state.binding.revision, reason: "reconciled_after_crash" });
  assert.equal(uncertain.state, "uncertain");
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test("posted timestamp is durable and transition is idempotent", () => {
  const db = new Database(":memory:");
  const { binding, outputs } = fixture(db);
  const queued = outputs.enqueueAndAdvance({ native, expectedCursor: null, cursor: 1,
    event: { type: "final", text: "answer" },
    nativeEventId: "event-post", bindingId: binding.id, bindingRevision: binding.revision }).delivery;
  outputs.claimNext({ bindingId: binding.id, bindingRevision: binding.revision });
  const posted = outputs.markPosted({ deliveryId: queued.id, bindingId: binding.id,
    bindingRevision: binding.revision, slackMessageTs: "200.02" });
  assert.equal(posted.state, "posted");
  assert.equal(posted.slackMessageTs, "200.02");
  assert.equal(outputs.markPosted({ deliveryId: queued.id, bindingId: binding.id,
    bindingRevision: binding.revision, slackMessageTs: "200.02" }).slackMessageTs, "200.02");
  db.close();
});

test("stale binding cancels pending output without erasing attachment handles", () => {
  const db = new Database(":memory:");
  const { bindings, binding, outputs } = fixture(db);
  const event = { type: "final", text: "artifact", attachments: [{ handle: "output:abc" }] };
  const queued = outputs.enqueueAndAdvance({ native, expectedCursor: null, cursor: { offset: 2 }, event,
    nativeEventId: "event-attachment", bindingId: binding.id, bindingRevision: binding.revision }).delivery;
  bindings.detach({ bindingId: binding.id, revision: binding.revision });
  assert.equal(outputs.claimNext({ bindingId: binding.id, bindingRevision: binding.revision }), null);
  const canceled = outputs.getDelivery({ deliveryId: queued.id });
  assert.equal(canceled.state, "canceled");
  assert.deepEqual(canceled.event.attachments, [{ handle: "output:abc" }]);
  db.close();
});

test("status card keeps exactly one update target per binding revision", () => {
  const db = new Database(":memory:");
  const { binding, outputs } = fixture(db);
  outputs.setStatusMessage({ bindingId: binding.id, bindingRevision: binding.revision, slackMessageTs: "300.01" });
  const updated = outputs.setStatusMessage({ bindingId: binding.id, bindingRevision: binding.revision,
    slackMessageTs: "300.02" });
  assert.equal(updated.slackMessageTs, "300.02");
  assert.equal(db.prepare("SELECT count(*) AS count FROM bridge_output_status_messages").get().count, 1);
  db.close();
});

test("enqueue rejects a binding that does not own the native stream", () => {
  const db = new Database(":memory:");
  const { binding, outputs } = fixture(db);
  assert.throws(() => outputs.enqueueAndAdvance({ native: { ...native, nativeSessionId: "other" },
    expectedCursor: null, cursor: 1,
    event: {}, nativeEventId: "event-wrong", bindingId: binding.id, bindingRevision: binding.revision }),
  (error) => error instanceof BridgeOutputError && error.code === "BINDING_MISMATCH");
  assert.equal(outputs.getCursor({ native: { ...native, nativeSessionId: "other" } }), null);
  db.close();
});
