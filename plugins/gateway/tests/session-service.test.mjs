import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { BridgeBindingStore } from "../src/session-bridge/binding-store.mjs";
import { LiveSessionBridge } from "../src/session-bridge/service.mjs";
import { BridgeOutputStore } from "../src/session-bridge/output-store.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const OWNER = "UOWNER123";
const OTHER_ADMIN = "UADMIN456";
const slack = { workspaceId: "TACME123", channelId: "DACME456", threadTs: "1770000000.000100" };
const nativeIdentity = { serverId: "server-a", terminalId: "terminal-1", nativeSessionId: "native-a" };

function event(text, overrides = {}) {
  return {
    ...slack,
    ts: overrides.ts ?? "1770000001.000100",
    userId: overrides.userId ?? OWNER,
    isDm: true,
    text,
    attachments: [],
    ...overrides,
  };
}

function createFixture(t, overrides = {}) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  const store = new BridgeBindingStore(db);
  const calls = { listLive: 0, getLive: 0, submit: 0, interrupt: 0, meta: 0, intake: 0 };
  const snapshot = {
    native: nativeIdentity,
    harness: "example",
    model: "example-model",
    state: "idle",
    capabilities: ["steer", "queue", "interrupt"],
  };
  const native = {
    async listLive() {
      calls.listLive += 1;
      return [{ handle: "live-one", native: nativeIdentity, harness: "example", summary: "Synthetic session" }];
    },
    async getLive() {
      calls.getLive += 1;
      return snapshot;
    },
    async submit() {
      calls.submit += 1;
      return { status: "accepted" };
    },
    async interrupt() {
      calls.interrupt += 1;
      return { status: "accepted" };
    },
    ...overrides.native,
  };
  const meta = overrides.meta ?? {
    async respond() {
      calls.meta += 1;
      return "Separate commentary";
    },
  };
  const attachmentIntake = overrides.attachmentIntake ?? (async () => {
    calls.intake += 1;
    return [];
  });
  const bridge = new LiveSessionBridge({
    store,
    native,
    meta,
    attachmentIntake,
    outputStore: overrides.outputStore,
    artifactPublisher: overrides.artifactPublisher,
    trustedSlackUserIds: [OWNER, OTHER_ADMIN],
  });
  const posted = [];
  const io = { async postMessage(message) { posted.push(message); } };
  return { bridge, store, calls, posted, io, snapshot };
}

test("status updates the one existing bridge card instead of posting another", async (t) => {
  const card = "1770000002.000100";
  const fixture = createFixture(t, { outputStore: { getStatusMessage: () => ({ slackMessageTs: card }) } });
  fixture.store.attach({ native: nativeIdentity, slack, actorUserId: OWNER });
  const updates = [], adopted = [];
  const io = { ...fixture.io,
    async adoptMessage({ ts }) { adopted.push(ts); },
    async updateMessage(message) { updates.push(message); },
  };
  const result = await fixture.bridge.routeInbound({ event: event('!session status'), identity: { canonicalAdmin: true }, io });
  assert.equal(result.disposition, 'delivered');
  assert.deepEqual(adopted, [card]);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].ts, card);
  assert.equal(fixture.posted.length, 0);
});

test("load cannot rewind a cursor advanced by the output pump during bootstrap", async (t) => {
  const f = createFixture(t);
  const output = new BridgeOutputStore(f.store.db);
  f.bridge.outputStore = output;
  const old = f.store.attach({ native: nativeIdentity, slack, actorUserId: OWNER }).binding;
  const fence = { native: nativeIdentity, bindingId: old.id, bindingRevision: old.revision, events: [] };
  output.enqueueBatchAndAdvance({ ...fence, expectedCursor: null, cursor: { offset: 10 } });
  f.bridge.native.bootstrap = async () => {
    output.enqueueBatchAndAdvance({ ...fence, expectedCursor: { offset: 10 }, cursor: { offset: 30 } });
    return { offset: 20 };
  };
  const result = await f.bridge.routeInbound({ event: event('!session load live-one'), identity: { canonicalAdmin: true }, io: f.io });
  assert.equal(result.disposition, 'unavailable');
  assert.deepEqual(output.getCursor({ native: nativeIdentity }), { offset: 30 });
  assert.equal(f.store.getByThread({ slack }).id, old.id);
  assert.equal(f.store.getByThread({ slack }).revision, old.revision);
});

test("explicit artifact publishing is owner-bound, claimed once, and never native input", async (t) => {
  const uploads = [];
  const f = createFixture(t, { artifactPublisher: { async publish(input) { uploads.push(input); return { status: 'published' }; } } });
  f.store.attach({ native: nativeIdentity, slack, actorUserId: OWNER });
  const request = { event: event('!session publish quarterly report.pdf'), identity: { canonicalAdmin: true }, io: f.io };
  assert.equal((await f.bridge.routeInbound({ ...request, event: { ...request.event, userId: OTHER_ADMIN } })).disposition, 'rejected');
  assert.equal(uploads.length, 0);
  assert.equal((await f.bridge.routeInbound(request)).disposition, 'delivered');
  assert.equal((await f.bridge.routeInbound(request)).disposition, 'duplicate');
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0], { native: nativeIdentity, filename: 'quarterly report.pdf', ...slack });
  assert.equal(f.calls.submit, 0);
});

test("ambiguous artifact upload is never retried", async (t) => {
  let uploads = 0;
  const f = createFixture(t, { artifactPublisher: { async publish() { uploads++; return { status: 'uncertain' }; } } });
  f.store.attach({ native: nativeIdentity, slack, actorUserId: OWNER });
  const request = { event: event('!session publish output.png'), identity: { canonicalAdmin: true }, io: f.io };
  assert.equal((await f.bridge.routeInbound(request)).disposition, 'uncertain');
  assert.equal((await f.bridge.routeInbound(request)).disposition, 'duplicate');
  assert.equal(uploads, 1);
});

function attach(store) {
  return store.attach({ native: nativeIdentity, slack, actorUserId: OWNER }).binding;
}

test("control messages with attachments report rejection instead of silently dropping files", async (t) => {
  const f = createFixture(t);
  const result = await f.bridge.routeInbound({ event: event("!session load live-one", { attachments: [{ providerFileId: 'FEXAMPLE' }] }), identity: { canonicalAdmin: true }, io: f.io });
  assert.equal(result.disposition, 'attachments_not_submitted');
  assert.equal(f.calls.listLive, 0);
  assert.equal(f.calls.submit, 0);
  assert.match(f.posted[0].text, /Files were not submitted/);
});

test("bound DM control is owner-gated even for another canonical trusted admin", async (t) => {
  const f = createFixture(t);
  attach(f.store);
  const result = await f.bridge.routeInbound({
    event: event("hello", { userId: OTHER_ADMIN }),
    identity: { canonicalAdmin: true },
    io: f.io,
  });
  assert.equal(result.disposition, "rejected");
  assert.equal(f.calls.getLive, 0);
  assert.equal(f.calls.submit, 0);
  assert.match(f.posted[0].text, /cannot control/);
});

test("load selects only the current live list and duplicate receipt preserves revision", async (t) => {
  const f = createFixture(t);
  const loadEvent = event("!session load live-one");
  const first = await f.bridge.routeInbound({ event: loadEvent, identity: { canonicalAdmin: true }, io: f.io });
  assert.equal(first.disposition, "loaded");
  const revision = first.binding.revision;
  const duplicate = await f.bridge.routeInbound({ event: loadEvent, identity: { canonicalAdmin: true }, io: f.io, source: "watcher" });
  assert.equal(duplicate.disposition, "duplicate");
  assert.equal(f.store.getByThread({ slack }).revision, revision);
  assert.equal(f.calls.listLive, 1);

  const missingEvent = event("!session load historical-only", { ts: "1770000002.000100" });
  const missing = await f.bridge.routeInbound({ event: missingEvent, identity: { canonicalAdmin: true }, io: f.io });
  assert.equal(missing.disposition, "not_found");
  assert.equal(f.store.getByThread({ slack }).revision, revision);
});

test("direct and watcher ingress share durable message deduplication", async (t) => {
  const f = createFixture(t);
  attach(f.store);
  const inbound = event("do the thing");
  const direct = await f.bridge.routeInbound({ event: inbound, identity: { canonicalAdmin: true }, io: f.io, source: "direct" });
  const watcher = await f.bridge.routeInbound({ event: inbound, identity: { canonicalAdmin: true }, io: f.io, source: "watcher" });
  assert.equal(direct.disposition, "delivered");
  assert.equal(watcher.disposition, "duplicate");
  assert.equal(watcher.deliveryState, "delivered");
  assert.equal(f.calls.submit, 1);
});

test("ambiguous native submit becomes uncertain and is never automatically retried", async (t) => {
  let attempts = 0;
  const f = createFixture(t, {
    native: {
      async submit() {
        attempts += 1;
        throw new Error("timeout after possible acceptance");
      },
    },
  });
  attach(f.store);
  const inbound = event("possibly accepted");
  const first = await f.bridge.routeInbound({ event: inbound, identity: { canonicalAdmin: true }, io: f.io });
  const replay = await f.bridge.routeInbound({ event: inbound, identity: { canonicalAdmin: true }, io: f.io, source: "watcher" });
  assert.equal(first.disposition, "uncertain");
  assert.equal(replay.disposition, "duplicate");
  assert.equal(replay.deliveryState, "uncertain");
  assert.equal(attempts, 1);
});

test("btw uses only the separate commentary service, never native submit", async (t) => {
  const f = createFixture(t);
  attach(f.store);
  const result = await f.bridge.routeInbound({
    event: event("btw summarize status"),
    identity: { canonicalAdmin: true },
    io: f.io,
  });
  assert.equal(result.disposition, "delivered");
  assert.equal(f.calls.meta, 1);
  assert.equal(f.calls.submit, 0);
  assert.equal(f.calls.interrupt, 0);
  assert.match(f.posted[0].text, /Separate commentary/);
});

test("attachment intake failure fails closed without native delivery or normal-chat fallback", async (t) => {
  let intakeCalls = 0;
  const f = createFixture(t, {
    attachmentIntake: async () => {
      intakeCalls += 1;
      throw new Error("synthetic download failure");
    },
  });
  attach(f.store);
  const inbound = event("inspect", {
    attachments: [{ providerFileId: "file-one", filename: "example.txt", mime: "text/plain" }],
  });
  const result = await f.bridge.routeInbound({ event: inbound, identity: { canonicalAdmin: true }, io: f.io });
  assert.equal(result.handled, true);
  assert.equal(result.disposition, "uncertain");
  assert.equal(intakeCalls, 1);
  assert.equal(f.calls.submit, 0);
  assert.match(f.posted[0].text, /not retried/);
});

test('numbered choices remain pinned to the listing despite native reorder and another owner list', async (t) => {
  const f = createFixture(t);
  await f.bridge.routeInbound({ event: event('session list'), identity: { canonicalAdmin: true }, io: f.io });
  assert.match(f.posted[0].text, /^1\. example · Synthetic session · live-one\n\nReply here with session load 1/);
  const loaded = await f.bridge.routeInbound({ event: event('session load 1', { ts: '1770000002.000100' }), identity: { canonicalAdmin: true }, io: f.io });
  assert.equal(loaded.disposition, 'loaded');
  assert.deepEqual(loaded.binding.native, nativeIdentity);
  const other = await f.bridge.routeInbound({ event: event('session load 1', { threadTs: '1770000003.000100', ts: '1770000004.000100' }), identity: { canonicalAdmin: true }, io: f.io });
  assert.equal(other.disposition, 'not_found');
});

test('a number never retargets a disappeared session to a new live entry', async (t) => {
  let live = [{ handle: 'live-one', native: nativeIdentity }];
  const f = createFixture(t, { native: { listLive: async () => live } });
  await f.bridge.routeInbound({ event: event('session list'), identity: { canonicalAdmin: true }, io: f.io });
  live = [{ handle: 'replacement', native: { ...nativeIdentity, nativeSessionId: 'replacement' } }];
  assert.equal((await f.bridge.routeInbound({ event: event('session load 1', { ts: '1770000002.000100' }), identity: { canonicalAdmin: true }, io: f.io })).disposition, 'not_found');
});

test('ordinary unmentioned text and files forward and receive visible feedback', async (t) => {
  const f = createFixture(t);
  attach(f.store);
  const result = await f.bridge.routeInbound({ event: event('Please read this', { attachments: [{ providerFileId: 'FEXAMPLE' }] }), identity: { canonicalAdmin: true }, io: f.io });
  assert.equal(result.disposition, 'delivered');
  assert.equal(f.calls.intake, 1);
  assert.equal(f.calls.submit, 1);
  assert.match(f.posted.at(-1).text, /Forwarded.*1 attachment/);
});

test('the forwarding notice becomes the progress card, while queue notices do not replace it', async (t) => {
  const f = createFixture(t);
  const output = new BridgeOutputStore(f.store.db);
  f.bridge.outputStore = output;
  const binding = f.store.attach({ native: nativeIdentity, slack, actorUserId: OWNER }).binding;
  const card = '1770000002.000100';
  const io = { async postMessage() { return { ts: card }; } };
  const request = { identity: { canonicalAdmin: true }, io };
  assert.equal((await f.bridge.routeInbound({ ...request, event: event('Please work') })).disposition, 'delivered');
  const fence = { bindingId: binding.id, bindingRevision: binding.revision };
  assert.equal(output.getStatusMessage(fence).slackMessageTs, card);
  await f.bridge.routeInbound({ ...request, event: event('queue Then review', { ts: '1770000003.000100' }), io: { async postMessage() { return { ts: '1770000004.000100' }; } } });
  assert.equal(output.getStatusMessage(fence).slackMessageTs, card);
});

test('moved synced threads stay out of normal chat and the normal watcher', async (t) => {
  const f = createFixture(t);
  attach(f.store);
  f.store.attach({ native: nativeIdentity, slack: { ...slack, threadTs: '1770000004.000100' }, actorUserId: OWNER });
  assert.equal(f.bridge.hasBinding(slack), true);
  assert.equal((await f.bridge.routeInbound({ event: event('hello'), identity: { canonicalAdmin: true }, io: f.io })).disposition, 'disconnected');
  assert.equal(f.calls.submit, 0);
  assert.match(f.posted.at(-1).text, /Nothing was forwarded/);
});
