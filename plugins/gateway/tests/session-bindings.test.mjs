import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

import { BridgeBindingError, BridgeBindingStore } from "../src/session-bridge/binding-store.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const nativeA = { serverId: "server-a", terminalId: "terminal-1", nativeSessionId: "native-a" };
const nativeB = { serverId: "server-a", terminalId: "terminal-2", nativeSessionId: "native-b" };
const threadA = { workspaceId: "workspace-a", channelId: "channel-1", threadTs: "1000.001" };
const threadB = { workspaceId: "workspace-a", channelId: "channel-1", threadTs: "1000.002" };

function createStore(database) {
  let sequence = 0;
  return new BridgeBindingStore(database, {
    now: () => `2026-09-06T12:00:${String(sequence).padStart(2, "0")}.000Z`,
    idFactory: () => `id-${++sequence}`,
  });
}

test("reattach atomically displaces native and thread conflicts and fences revisions", () => {
  const db = new Database(":memory:");
  const store = createStore(db);
  const first = store.attach({ native: nativeA, slack: threadA, actorUserId: "user-1" }).binding;
  const pending = store.claimInbound({
    slackMessage: { ...threadA, messageTs: "1000.0001" },
    bindingId: first.id,
    bindingRevision: first.revision,
  }).claim;
  const second = store.attach({ native: nativeB, slack: threadB, actorUserId: "user-2" }).binding;
  const reattached = store.attach({ native: nativeA, slack: threadB, actorUserId: "user-3" });

  assert.deepEqual(new Set(reattached.displaced.map((binding) => binding.id)), new Set([first.id, second.id]));
  assert.ok(reattached.displaced.every((binding) => binding.state === "displaced"));
  assert.ok(reattached.binding.revision > second.revision);
  assert.equal(store.getByNative({ native: nativeA }).id, reattached.binding.id);
  assert.equal(store.getByThread({ slack: threadB }).id, reattached.binding.id);
  assert.equal(store.getByThread({ slack: threadA }), null);
  assert.equal(store.getInbound({ ...threadA, messageTs: "1000.0001" }).state, "uncertain");
  assert.throws(
    () => store.markDelivered({ claimId: pending.id, bindingId: first.id, bindingRevision: first.revision }),
    (error) => error instanceof BridgeBindingError && error.code === "BINDING_INACTIVE",
  );
  assert.throws(
    () => store.assertRevision({ bindingId: first.id, revision: first.revision }),
    (error) => error instanceof BridgeBindingError && error.code === "BINDING_INACTIVE",
  );
  db.close();
});

test("inbound claim deduplicates across ingress surfaces and rejects binding mismatch", () => {
  const db = new Database(":memory:");
  const store = createStore(db);
  const binding = store.attach({ native: nativeA, slack: threadA, actorUserId: "trusted-user" }).binding;
  const slackMessage = { ...threadA, messageTs: "1000.101" };
  const first = store.claimInbound({
    slackMessage,
    bindingId: binding.id,
    bindingRevision: binding.revision,
    ingressSurface: "events-api",
  });
  const duplicate = store.claimInbound({
    slackMessage,
    bindingId: binding.id,
    bindingRevision: binding.revision,
    ingressSurface: "socket-mode",
  });
  assert.equal(first.claimed, true);
  assert.equal(duplicate.claimed, false);
  assert.equal(duplicate.claim.id, first.claim.id);
  assert.equal(duplicate.claim.ingressSurface, "events-api");

  assert.throws(
    () => store.claimInbound({
      slackMessage: { ...threadA, threadTs: threadB.threadTs, messageTs: "1000.102" },
      bindingId: binding.id,
      bindingRevision: binding.revision,
    }),
    (error) => error instanceof BridgeBindingError && error.code === "BINDING_MISMATCH",
  );
  db.close();
});

test("claimed messages survive reopen and never become automatically retryable", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "bridge-bindings-"));
  const filename = path.join(directory, "bindings.sqlite");
  let db = new Database(filename);
  let store = createStore(db);
  const binding = store.attach({ native: nativeA, slack: threadA, actorUserId: "trusted-user" }).binding;
  const slackMessage = { ...threadA, messageTs: "1000.201" };
  const claimed = store.claimInbound({ slackMessage, bindingId: binding.id, bindingRevision: binding.revision });
  db.close();

  db = new Database(filename);
  store = createStore(db);
  const duplicate = store.claimInbound({ slackMessage, bindingId: binding.id, bindingRevision: binding.revision });
  assert.equal(duplicate.claimed, false);
  assert.equal(duplicate.claim.state, "claimed");
  const uncertain = store.markUncertain({
    claimId: claimed.claim.id,
    bindingId: binding.id,
    bindingRevision: binding.revision,
    reason: "reconciled_after_restart",
  });
  assert.equal(uncertain.state, "uncertain");
  assert.equal(uncertain.uncertaintyReason, "reconciled_after_restart");
  assert.equal(store.claimInbound({ slackMessage, bindingId: binding.id, bindingRevision: binding.revision }).claim.state, "uncertain");
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test("delivery transitions are fenced by binding id and revision", () => {
  const db = new Database(":memory:");
  const store = createStore(db);
  const binding = store.attach({ native: nativeA, slack: threadA, actorUserId: "trusted-user" }).binding;
  const claimed = store.claimInbound({
    slackMessage: { ...threadA, messageTs: "1000.301" },
    bindingId: binding.id,
    bindingRevision: binding.revision,
  }).claim;
  assert.throws(
    () => store.markDelivered({ claimId: claimed.id, bindingId: binding.id, bindingRevision: binding.revision + 1 }),
    (error) => error instanceof BridgeBindingError && error.code === "BINDING_MISMATCH",
  );
  const delivered = store.markDelivered({ claimId: claimed.id, bindingId: binding.id, bindingRevision: binding.revision });
  assert.equal(delivered.state, "delivered");
  assert.equal(store.markDelivered({ claimId: claimed.id, bindingId: binding.id, bindingRevision: binding.revision }).state, "delivered");
  assert.throws(
    () => store.markUncertain({ claimId: claimed.id, bindingId: binding.id, bindingRevision: binding.revision }),
    (error) => error instanceof BridgeBindingError && error.code === "INVALID_CLAIM_STATE",
  );
  db.close();
});

test("detach and exit tombstone bindings and cancel claimed inbound work", () => {
  const db = new Database(":memory:");
  const store = createStore(db);
  const binding = store.attach({ native: nativeA, slack: threadA, actorUserId: "trusted-user" }).binding;
  const claim = store.claimInbound({
    slackMessage: { ...threadA, messageTs: "1000.401" },
    bindingId: binding.id,
    bindingRevision: binding.revision,
  }).claim;
  const detached = store.detach({ bindingId: binding.id, revision: binding.revision, reason: "operator_detach" });
  assert.equal(detached.state, "detached");
  assert.equal(store.getInbound({ ...threadA, messageTs: "1000.401" }).state, "uncertain");
  assert.equal(store.getInbound({ ...threadA, messageTs: "1000.401" }).uncertaintyReason, "binding_ended");
  assert.throws(
    () => store.markDelivered({ claimId: claim.id, bindingId: binding.id, bindingRevision: binding.revision }),
    (error) => error instanceof BridgeBindingError && error.code === "BINDING_INACTIVE",
  );

  const next = store.attach({ native: nativeB, slack: threadB, actorUserId: "trusted-user" }).binding;
  assert.equal(store.exit({ bindingId: next.id, revision: next.revision }).state, "exited");
  db.close();
});
