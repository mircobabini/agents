import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { BridgeBindingStore } from "../src/session-bridge/binding-store.mjs";
import { BridgeOutputStore } from "../src/session-bridge/output-store.mjs";
import { SessionOutputPump } from "../src/session-bridge/output-pump.mjs";
import { createSlackBridgeIo } from "../src/platforms/slack/session-bridge-seam.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const nativeId = { serverId: "server-a", terminalId: "terminal-a", nativeSessionId: "session-a" };

function fixture(readOutput, ioOverrides = {}, options = {}) {
  const db = new Database(":memory:");
  let id = 0;
  const bindingStore = new BridgeBindingStore(db, { idFactory: () => `binding-${++id}` });
  const binding = bindingStore.attach({ native: nativeId,
    slack: { workspaceId: "workspace-a", channelId: "channel-a", threadTs: "100.1" },
    actorUserId: "admin-a" }).binding;
  const outputStore = new BridgeOutputStore(db, { idFactory: () => `delivery-${++id}` });
  outputStore.enqueueBatchAndAdvance({ native: nativeId, expectedCursor: null, cursor: { offset: 0 }, events: [],
    bindingId: binding.id, bindingRevision: binding.revision });
  const calls = { posts: [], updates: [], adopts: [] };
  const io = {
    async postMessage(message) { calls.posts.push(message); return { ts: `200.${calls.posts.length}` }; },
    async updateMessage(message) { calls.updates.push(message); },
    async adoptMessage(target) { calls.adopts.push(target); return target; },
    ...ioOverrides,
  };
  const pump = new SessionOutputPump({ bindingStore, outputStore, native: {
    bootstrap: async () => ({ offset: 0 }), readOutput,
  },
    ioFactory: async () => io, humanName: "Operator", logger: { warn() {} }, ...options });
  return { db, bindingStore, binding, outputStore, calls, pump };
}

test("persists deltas with the cursor, then resolves a later reference-only final", async () => {
  const polls = [
    { cursor: { offset: 1 }, events: [{ type: "output_delta", messageId: "answer-1", text: "hel" }],
      snapshot: { state: "working", harness: "pi", model: "model-a" }, alive: true },
    { cursor: { offset: 2 }, events: [
      { type: "output_delta", messageId: "answer-1", text: "lo" },
      { type: "final", messageId: "answer-1" },
    ], snapshot: { state: "done", harness: "pi", model: "model-a" }, alive: true },
  ];
  const state = fixture(async () => polls.shift());
  await state.pump.pollNow();
  assert.equal(state.outputStore.getProvisional({ native: nativeId, messageId: "answer-1",
    phase: `commentary@binding-${state.binding.revision}` }), "hel");
  assert.deepEqual(state.outputStore.getCursor({ native: nativeId }), { offset: 1 });
  assert.equal(state.calls.posts.length, 1, "first post is the persisted status card, not a draft");

  await state.pump.pollNow();
  assert.equal(state.outputStore.getProvisional({ native: nativeId, messageId: "answer-1",
    phase: `commentary@binding-${state.binding.revision}` }), null);
  assert.equal(state.calls.posts[1].blocks[0].elements[0].elements[0].text, "hello");
  assert.equal(state.calls.updates.length, 1);
  state.db.close();
});

test("mirrors only explicitly terminal-origin input with the configured human label", async () => {
  const state = fixture(async () => ({ cursor: 1, alive: true, snapshot: { state: "idle" }, events: [
    { type: "input", messageId: "unknown", text: "do not echo" },
    { type: "input", messageId: "terminal", source: "interactive", text: "local note" },
  ] }));
  await state.pump.pollNow();
  const publicBodies = state.calls.posts.map((message) => message.text);
  assert.ok(publicBodies.includes("Operator (terminal):\nlocal note"));
  assert.ok(!publicBodies.some((text) => text.includes("do not echo")));
  state.db.close();
});

test("an ambiguous post is durable uncertain and is not retried", async () => {
  let attempts = 0;
  let answerAttempts = 0;
  const state = fixture(async () => ({ cursor: 1, alive: true, snapshot: {},
    events: [{ type: "final", messageId: "answer", text: "public answer" }] }), {
    async postMessage(message) {
      attempts += 1;
      if (message.text === "public answer") answerAttempts += 1;
      throw new Error("socket closed after send");
    },
  });
  await state.pump.pollNow();
  const row = state.db.prepare("SELECT state, uncertainty_reason FROM bridge_native_output_deliveries").get();
  assert.deepEqual(row, { state: "uncertain", uncertainty_reason: "post_outcome_unknown" });
  await state.pump.pollNow();
  assert.equal(answerAttempts, 1, "uncertain output is not retried");
  assert.equal(attempts, 2, "uncertain reply and status posts are not retried");
  state.db.close();
});

test("a binding without a cursor bootstraps at current output and returns without reading history", async () => {
  const db = new Database(":memory:");
  const bindingStore = new BridgeBindingStore(db, { idFactory: () => "binding-bootstrap" });
  const binding = bindingStore.attach({ native: nativeId,
    slack: { workspaceId: "workspace-a", channelId: "channel-a", threadTs: "100.1" }, actorUserId: "admin-a" }).binding;
  const outputStore = new BridgeOutputStore(db);
  let reads = 0;
  const pump = new SessionOutputPump({ bindingStore, outputStore, humanName: "Operator", logger: { warn() {} },
    native: {
      async bootstrap(value) { assert.deepEqual(value, nativeId); return { inode: 7, offset: 900 }; },
      async readOutput() { reads += 1; throw new Error("must not read on bootstrap tick"); },
    },
    ioFactory: async () => ({ postMessage() {}, updateMessage() {}, adoptMessage() {} }),
  });
  await pump.pollNow();
  assert.equal(reads, 0);
  assert.deepEqual(outputStore.getCursor({ native: nativeId }), { inode: 7, offset: 900 });
  assert.equal(bindingStore.assertRevision({ bindingId: binding.id, revision: binding.revision }).state, "active");
  db.close();
});

test("read transport failure never exits a binding, while native alive=false does", async () => {
  let fail = true;
  const state = fixture(async () => {
    if (fail) throw new Error("transport unavailable");
    return { cursor: 0, events: [], snapshot: { state: "disconnected" }, alive: false };
  });
  await state.pump.pollNow();
  assert.equal(state.bindingStore.getByNative({ native: nativeId }).state, "active");
  fail = false;
  await state.pump.pollNow();
  assert.equal(state.bindingStore.getByNative({ native: nativeId }), null);
  assert.equal(state.bindingStore.getByNative({ native: nativeId, activeOnly: false }).state, "exited");
  assert.equal(state.calls.posts.at(-1).blocks[0].text.text, "Disconnected");
  state.db.close();
});

test("native cursor reset ignores replay events, posts a reconnect notice, and exits", async () => {
  const state = fixture(async () => ({
    cursor: { inode: 2, offset: 900 },
    reset: { reason: "rotation" },
    alive: true,
    snapshot: { state: "working", harness: "claude", model: "model-a" },
    events: [{ type: "final", messageId: "old-answer", text: "historical secret replay" }],
  }));
  state.outputStore.enqueueBatchAndAdvance({ native: nativeId, expectedCursor: { offset: 0 }, cursor: { offset: 1 },
    events: [], provisionalUpdates: [{ messageId: "old-answer",
      phase: `commentary@binding-${state.binding.revision}`, text: "old partial" }],
    bindingId: state.binding.id, bindingRevision: state.binding.revision });

  await state.pump.pollNow();
  const publicText = JSON.stringify(state.calls.posts);
  assert.match(publicText, /detached to prevent replay/);
  assert.doesNotMatch(publicText, /historical secret replay|old partial/);
  assert.deepEqual(state.outputStore.getCursor({ native: nativeId }), { inode: 2, offset: 900 });
  assert.equal(state.bindingStore.getByNative({ native: nativeId }), null);
  assert.equal(state.bindingStore.getByNative({ native: nativeId, activeOnly: false }).endReason, "native_output_reset");

  const rebound = state.bindingStore.attach({ native: nativeId,
    slack: { workspaceId: "workspace-a", channelId: "channel-a", threadTs: "100.2" },
    actorUserId: "admin-a" }).binding;
  const reboundPosts = [];
  const reboundPump = new SessionOutputPump({ bindingStore: state.bindingStore, outputStore: state.outputStore,
    humanName: "Operator", logger: { warn() {} }, native: {
      bootstrap: async () => { throw new Error("cursor already exists"); },
      readOutput: async () => ({ cursor: { inode: 2, offset: 901 }, reset: null, alive: true, snapshot: {},
        events: [{ type: "final", messageId: "old-answer" }] }),
    }, ioFactory: async () => ({
      async postMessage(message) { reboundPosts.push(message); return { ts: `300.${reboundPosts.length}` }; },
      async updateMessage() {}, async adoptMessage() {},
    }) });
  await reboundPump.pollNow();
  assert.equal(reboundPosts.length, 1, "only the new binding status is posted");
  assert.doesNotMatch(JSON.stringify(reboundPosts), /old partial/);
  assert.equal(state.bindingStore.assertRevision({ bindingId: rebound.id, revision: rebound.revision }).state, "active");
  state.db.close();
});

test("reset with undefined snapshot fields still records the reset and advances the cursor", async () => {
  // herdr-native getLive() yields lastFinal: undefined; a rejected reset batch
  // used to retry forever without ever posting the detach notice.
  const state = fixture(async () => ({
    cursor: { inode: 3, offset: 10 },
    reset: { reason: "restart" },
    alive: true,
    snapshot: { state: "idle", harness: "pi", lastFinal: undefined, capabilities: undefined },
    events: [],
  }));
  await state.pump.pollNow();
  assert.match(JSON.stringify(state.calls.posts), /detached to prevent replay/);
  assert.deepEqual(state.outputStore.getCursor({ native: nativeId }), { inode: 3, offset: 10 });
  assert.equal(state.bindingStore.getByNative({ native: nativeId, activeOnly: false }).endReason, "native_output_reset");
  state.db.close();
});

test("pending reset notice blocks reads from the new epoch until transport recovers", async () => {
  let reads = 0;
  const state = fixture(async () => {
    reads += 1;
    return { cursor: { epoch: 2, sequence: 8 }, reset: true, alive: true, snapshot: {},
      events: [{ type: "final", messageId: "replay", text: "must stay private" }] };
  });
  const workingFactory = state.pump.ioFactory;
  state.pump.ioFactory = async () => { throw new Error("Slack unavailable"); };
  await state.pump.pollNow();
  assert.equal(reads, 1);
  assert.equal(state.bindingStore.getByNative({ native: nativeId }).state, "active");

  state.pump.ioFactory = workingFactory;
  await state.pump.pollNow();
  assert.equal(reads, 1, "the durable reset fence prevents reading the replacement epoch");
  assert.equal(state.bindingStore.getByNative({ native: nativeId }), null);
  assert.doesNotMatch(JSON.stringify(state.calls.posts), /must stay private/);
  state.db.close();
});

test("per-binding polls do not overlap and stop waits for the active poll", async () => {
  let release;
  let reads = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const state = fixture(async () => { reads += 1; await gate; return { cursor: 1, events: [], snapshot: {}, alive: true }; });
  const first = state.pump.pollNow();
  const second = state.pump.pollNow();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  const stopping = state.pump.stop();
  release();
  await Promise.all([first, second, stopping]);
  state.db.close();
});

test("status adopts its persisted target and ignores elapsed-only changes", async () => {
  let startedAt = 1000;
  const state = fixture(async () => ({ cursor: startedAt++, events: [], alive: true,
    snapshot: { state: "working", turnStartedAt: startedAt, harness: "claude", model: "model-a" } }));
  await state.pump.pollNow();
  await state.pump.pollNow();
  assert.equal(state.calls.posts.length, 1);
  assert.equal(state.calls.updates.length, 0);
  assert.equal(state.calls.adopts.length, 0);

  state.outputStore.setStatusMessage({ bindingId: state.binding.id, bindingRevision: state.binding.revision,
    slackMessageTs: "persisted.1", fingerprint: "different" });
  await state.pump.pollNow();
  assert.deepEqual(state.calls.adopts, [{ ts: "persisted.1" }]);
  assert.equal(state.calls.updates[0].ts, "persisted.1");
  state.db.close();
});

test("status create, adopt, and update use the real Slack bridge IO contract", async () => {
  let poll = 0;
  const state = fixture(async () => ({ cursor: ++poll, events: [], alive: true,
    snapshot: { state: poll === 1 ? "idle" : "working", harness: "claude", model: "model-a" } }));
  const sdk = { posts: [], updates: [], replies: [] };
  const client = {
    chat: {
      async postMessage(input) { sdk.posts.push(input); return { ts: "1700000001.000001" }; },
      async update(input) { sdk.updates.push(input); return { ok: true, ts: input.ts }; },
    },
    conversations: {
      async replies(input) {
        sdk.replies.push(input);
        return { messages: [{ ts: "1700000001.000001", thread_ts: "100.1", user: "UBOT1" }] };
      },
    },
  };
  state.pump.ioFactory = async () => createSlackBridgeIo(client,
    { channelId: "channel-a", threadTs: "100.1", botUserId: "UBOT1" });

  await state.pump.pollNow();
  await state.pump.pollNow();
  assert.equal(sdk.posts.length, 1);
  assert.deepEqual(sdk.replies[0], {
    channel: "channel-a", ts: "100.1", oldest: "1700000001.000001",
    latest: "1700000001.000001", inclusive: true, limit: 100,
  });
  assert.equal(sdk.updates.length, 1);
  assert.equal(sdk.updates[0].ts, "1700000001.000001");
  assert.equal(sdk.updates[0].channel, "channel-a");
  assert.equal(sdk.updates[0].blocks[0].text.text, "Working");
  state.db.close();
});
