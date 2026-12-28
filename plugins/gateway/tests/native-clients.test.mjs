import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createNativeClient, NativeClientError, NativeSessionClient } from "../src/session-bridge/adapters/native-clients.mjs";

const native = { serverId: "server-a", terminalId: "terminal-a", nativeSessionId: "session-a" };

class FakeCodex extends EventEmitter {
  constructor() {
    super();
    this.calls = [];
    this.closed = false;
    this.attached = new Map();
    this.thread = { id: "thread-a", sessionId: "session-a", canAcceptDirectInput: true,
      status: { type: "idle" }, turns: [] };
  }
  async connect() { this.calls.push(["connect"]); }
  async requireLiveThread(threadId, allowed) { this.calls.push(["requireLiveThread", threadId, allowed]); }
  async request(method, params) { this.calls.push(["request", method, params]); return { thread: this.thread }; }
  subscribe(_threadId, listener) { this.on("native", listener); return () => this.off("native", listener); }
  async snapshot() { return this.thread; }
  async submit(threadId, options) { this.calls.push(["submit", threadId, options]); return { turn: { id: "turn-new" } }; }
  async interrupt(threadId, options) { this.calls.push(["interrupt", threadId, options]); return {}; }
  async close() { this.closed = true; }
}

class FakeSocket extends EventEmitter {
  constructor() { super(); this.connecting = true; this.destroyed = false; this.sent = []; }
  setEncoding() {}
  write(data) { this.sent.push(JSON.parse(data)); }
  end() { this.destroyed = true; this.emit("close"); }
  destroy(error) { this.destroyed = true; this.emit("error", error); this.emit("close"); }
  connect() { this.connecting = false; this.emit("connect"); }
  frame(value) { this.emit("data", `${JSON.stringify(value)}\n`); }
}

function codexFixture(options = {}) {
  const adapter = new FakeCodex();
  const client = new NativeSessionClient({ codexAdapterFactory: () => adapter, epochFactory: () => "epoch-a", ...options });
  const descriptor = { harness: "codex", endpoint: "unix:///tmp/codex.sock", native,
    sessionId: "session-a", threadId: "thread-a" };
  return { adapter, client, descriptor };
}

async function piFixture(options = {}) {
  const socket = new FakeSocket();
  const client = new NativeSessionClient({ piConnect: () => socket, epochFactory: () => "epoch-pi", ...options });
  const descriptor = { harness: "pi", endpoint: "/tmp/pi.sock", token: "token-a", native, sessionId: "session-a" };
  const connecting = client.connect(descriptor);
  socket.connect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(socket.sent.shift(), { type: "hello", protocol: 1, token: "token-a" });
  socket.frame({ type: "ready", protocol: 1, session: { id: "session-a", herdr: { terminalId: "terminal-a" } } });
  await new Promise((resolve) => setImmediate(resolve));
  const status = socket.sent.shift();
  assert.equal(status.type, "status");
  socket.frame({ type: "response", id: status.id, ok: true,
    result: { idle: true, pending: false, session: { id: "session-a", herdr: { terminalId: "terminal-a" } } } });
  await connecting;
  return { socket, client, descriptor };
}

test("Codex connect uses loaded/read only, never resume, and pins identity locally", async () => {
  const { adapter, client, descriptor } = codexFixture();
  const snapshot = await client.connect(descriptor);
  assert.equal(snapshot.thread.id, "thread-a");
  assert.deepEqual(adapter.calls[1], ["requireLiveThread", "thread-a", ["thread-a"]]);
  assert.deepEqual(adapter.calls[2], ["request", "thread/read", { threadId: "thread-a", includeTurns: false }]);
  assert.equal(adapter.calls.some((call) => call.includes("thread/resume")), false);
  assert.equal(adapter.attached.get("thread-a"), "session-a");
  await client.close();
  assert.equal(adapter.closed, true);
});

test("factory returns an already-connected hub-contract client", async () => {
  const adapter = new FakeCodex();
  const descriptor = { harness: "codex", endpoint: "unix:///tmp/codex.sock", native,
    sessionId: "session-a", threadId: "thread-a" };
  const client = await createNativeClient(descriptor, { codexAdapterFactory: () => adapter });
  assert.equal((await client.snapshot()).thread.id, "thread-a");
  const cursor = await client.bootstrap();
  assert.equal(cursor, null);
  assert.equal((await client.readOutput({ cursor })).alive, true);
  await client.close();
});

test("Codex transcript bootstrap pins history and later reads completed public output only", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-codex-output-"));
  const directory = path.join(root, "2026", "09", "06");
  await mkdir(directory, { recursive: true });
  const transcriptPath = path.join(directory, "rollout-test-thread-a.jsonl");
  const row = (type, payload) => `${JSON.stringify({ timestamp: "2026-09-06T18:00:00.000Z", type, payload })}\n`;
  const completed = (item) => row("event_msg", { type: "item_completed", thread_id: "thread-a", turn_id: "turn-a", item });
  await writeFile(transcriptPath,
    row("session_meta", { id: "thread-a", session_id: "session-a" })
    + completed({ type: "AgentMessage", id: "old-final", phase: "final_answer", content: [{ type: "Text", text: "old" }] }));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { adapter, client, descriptor } = codexFixture();
  adapter.thread.path = transcriptPath;
  descriptor.codexTranscriptRoot = root;
  const connected = await client.connect(descriptor);
  assert.equal(connected.fullOutputCapability, true);
  assert.deepEqual(connected.outputCapabilities, ["submitted_input", "commentary", "final"]);
  const cursor = await client.bootstrap();
  assert.equal((await client.snapshot()).lastFinal, "old");

  await appendFile(transcriptPath,
    completed({ type: "UserMessage", id: "new-user", content: [{ type: "text", text: "hello" }] })
    + row("response_item", { type: "reasoning", text: "secret" })
    + completed({ type: "AgentMessage", id: "new-commentary", phase: "commentary", content: [{ type: "Text", text: "working" }] })
    + completed({ type: "AgentMessage", id: "new-final", phase: "final_answer", content: [{ type: "Text", text: "done" }] }));
  adapter.emit("native", { type: "final", eventId: "notification-duplicate", text: "must not duplicate" });
  const output = await client.readOutput({ cursor });
  assert.deepEqual(output.events.map((event) => event.type), ["input", "output", "final"]);
  assert.deepEqual(output.events.map((event) => event.text), ["hello", "working", "done"]);
  assert.equal(output.snapshot.lastFinal, "done");
  assert.equal(JSON.stringify(output.events).includes("secret"), false);
  assert.equal(JSON.stringify(output.events).includes("duplicate"), false);
  assert.deepEqual((await client.readOutput({ cursor: output.cursor })).events, []);

  adapter.thread.path = path.join(root, "changed.jsonl");
  await assert.rejects(client.readOutput({ cursor: output.cursor }),
    (error) => error instanceof NativeClientError && error.code === "IDENTITY_MISMATCH");
  await client.close();
});

test("Codex submit and current-only interrupt use observed turn/session preconditions", async () => {
  const { adapter, client, descriptor } = codexFixture();
  await client.connect(descriptor);
  const idleReceipt = await client.submit({ text: "early", delivery: "steer", requestId: "request-0" });
  assert.equal(idleReceipt.status, "accepted");
  assert.equal(adapter.calls.at(-1)[2].mode, "start");
  adapter.emit("native", { type: "turn_start", threadId: "thread-a", turnId: "turn-a" });
  const receipt = await client.submit({ text: "now", delivery: "steer", requestId: "request-1" });
  assert.equal(receipt.status, "accepted");
  assert.equal(adapter.calls.at(-1)[2].expectedTurnId, "turn-a");
  assert.equal(adapter.calls.at(-1)[2].expectedSessionId, "session-a");
  await assert.rejects(client.interrupt({ cancelQueued: true, requestId: "request-cancel-queued" }),
    (error) => error instanceof NativeClientError && error.code === "UNSUPPORTED_CONTROL");
  assert.notEqual(adapter.calls.at(-1)[0], "interrupt");
  const interrupted = await client.interrupt({ cancelQueued: false, requestId: "request-2" });
  assert.equal(interrupted.status, "accepted");
  assert.equal(adapter.calls.at(-1)[2].turnId, "turn-a");
  await client.close();
});

test("Codex without a pinned transcript is status-only and never mirrors notifications", async () => {
  const { adapter, client, descriptor } = codexFixture({ maxReplayEvents: 2 });
  const snapshot = await client.connect(descriptor);
  assert.equal(snapshot.fullOutputCapability, false);
  assert.deepEqual(snapshot.outputCapabilities, ["status"]);
  const observed = [];
  const unsubscribe = client.subscribe((event) => observed.push(event));
  adapter.emit("native", { type: "commentary", eventId: "one", text: "one" });
  adapter.emit("native", { type: "final", eventId: "two", text: "two" });
  adapter.emit("native", { type: "final", eventId: "three", text: "three" });
  const output = await client.readOutput({ cursor: { obsolete: true } });
  assert.deepEqual(output.reset, { reason: "transcript_unavailable" });
  assert.deepEqual(output.events, []);
  assert.deepEqual(observed, []);
  unsubscribe();
  await client.close();
});

test("Pi authenticates, maps queue input, and reports scheduled rather than accepted", async () => {
  const { socket, client } = await piFixture();
  const submitting = client.submit({ text: "later", attachments: [{ type: "file", path: "/tmp/input.txt" }],
    delivery: "queue", requestId: "request-pi" });
  const frame = socket.sent.shift();
  assert.equal(frame.deliverAs, "followUp");
  assert.deepEqual(frame.files, [{ path: "/tmp/input.txt" }]);
  socket.frame({ type: "response", id: "request-pi", ok: true,
    result: { dispatched: false, buffered: true, admission: "pending_agent_start" } });
  const receipt = await submitting;
  assert.equal(receipt.status, "scheduled");
  assert.equal(receipt.admission, "pi_bridge_buffered");
  assert.notEqual(receipt.status, "accepted");
  await client.close();
});

test("Pi abort is scheduled and public frames enter the replay stream", async () => {
  const { socket, client } = await piFixture();
  const events = [];
  client.subscribe((event) => events.push(event));
  socket.frame({ type: "output", phase: "commentary", messageId: "message-1", text: "visible" });
  socket.frame({ type: "input", source: "interactive", text: "typed", images: [], deliverAs: null });
  socket.frame({ type: "input", source: "extension", text: "bridged", images: [], deliverAs: "steer" });
  socket.frame({ type: "thought", text: "secret" });
  assert.deepEqual(events.map((event) => event.type), ["commentary", "submitted_input", "submitted_input"]);
  assert.deepEqual(events.slice(1).map((event) => event.source), ["terminal", "unknown"]);
  const aborting = client.interrupt({ cancelQueued: true, requestId: "abort-pi" });
  const abort = socket.sent.shift();
  assert.equal(abort.type, "abort");
  socket.frame({ type: "response", id: "abort-pi", ok: true, result: { accepted: true } });
  const receipt = await aborting;
  assert.equal(receipt.status, "scheduled");
  assert.notEqual(receipt.status, "accepted");
  await client.close();
});

test("Pi rejects a ready frame for a different native session", async () => {
  const socket = new FakeSocket();
  const client = new NativeSessionClient({ piConnect: () => socket, requestTimeoutMs: 100 });
  const connecting = client.connect({ harness: "pi", endpoint: "/tmp/pi.sock", token: "token", native, sessionId: "session-a" });
  socket.connect();
  await new Promise((resolve) => setImmediate(resolve));
  socket.frame({ type: "ready", protocol: 1, session: { id: "other", herdr: { terminalId: "terminal-a" } } });
  await assert.rejects(connecting, (error) => error instanceof NativeClientError && error.code === "IDENTITY_MISMATCH");
});
