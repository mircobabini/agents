import assert from "node:assert/strict";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PiSessionBridge } from "../src/session-bridge/adapters/pi-extension.mjs";

function fakePi({ entries = [] } = {}) {
  const handlers = new Map();
  const sent = [];
  const appended = [];
  const api = {
    on(name, handler) {
      handlers.set(name, handler);
    },
    sendUserMessage(content, options) {
      sent.push({ content, options });
    },
    appendEntry(customType, data) {
      appended.push({ customType, data });
    },
    getSessionName() {
      return "Synthetic session";
    },
  };
  const state = { idle: true, pending: false, aborts: 0 };
  const ctx = {
    mode: "tui",
    cwd: "/tmp/synthetic-project",
    sessionManager: {
      getSessionId: () => "synthetic-session-id",
      getSessionFile: () => "/tmp/synthetic-session.jsonl",
      getSessionName: () => "fallback name",
      getBranch: () => entries,
    },
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pending,
    abort: () => {
      state.aborts += 1;
    },
  };
  return {
    api,
    ctx,
    handlers,
    sent,
    appended,
    state,
    emit: async (name, event = {}) => handlers.get(name)?.({ type: name, ...event }, ctx),
  };
}

function frameReader(socket) {
  let buffer = "";
  const queued = [];
  const waiting = [];
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const frame = JSON.parse(line);
      const waiter = waiting.shift();
      if (waiter) waiter.resolve(frame);
      else queued.push(frame);
    }
  });
  socket.on("error", (error) => {
    while (waiting.length) waiting.shift().reject(error);
  });
  return () => {
    if (queued.length) return Promise.resolve(queued.shift());
    return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
  };
}

async function connect(socketPath, token = "test-token") {
  const socket = net.createConnection(socketPath);
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const next = frameReader(socket);
  socket.write(`${JSON.stringify({ type: "hello", protocol: 1, token })}\n`);
  return { socket, next, ready: await next() };
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-bridge-test-"));
  const socketPath = path.join(dir, "bridge.sock");
  const pi = fakePi(options);
  const bridge = new PiSessionBridge(pi.api, {
    socketPath,
    token: "test-token",
    env: {
      HERDR_PANE_ID: "w9:p4",
      HERDR_TERMINAL_ID: "term_synthetic",
      HERDR_WORKSPACE_ID: "w9",
      HERDR_TAB_ID: "w9:t2",
    },
  });
  bridge.register();
  await pi.emit("session_start", { reason: "startup" });
  t.after(async () => bridge.stop());
  return { ...pi, bridge, dir, socketPath };
}

test("authenticates a 0600 Unix socket and reports native Pi and Herdr identity", async (t) => {
  const fixture = await setup(t);
  assert.equal((await stat(fixture.socketPath)).mode & 0o777, 0o600);

  const rejected = await connect(fixture.socketPath, "wrong-token");
  assert.deepEqual(rejected.ready, { type: "error", error: "authentication_failed" });

  const client = await connect(fixture.socketPath);
  t.after(() => client.socket.destroy());
  assert.equal(client.ready.type, "ready");
  assert.equal(client.ready.session.id, "synthetic-session-id");
  assert.deepEqual(client.ready.session.herdr, {
    paneId: "w9:p4",
    terminalId: "term_synthetic",
    workspaceId: "w9",
    tabId: "w9:t2",
  });
  assert.deepEqual(client.ready.capabilities.delivery, ["steer", "followUp"]);
});

test("refuses to expose the companion bridge outside Pi tui mode", async () => {
  const pi = fakePi();
  pi.ctx.mode = "rpc";
  const bridge = new PiSessionBridge(pi.api, {
    socketPath: "/tmp/unused-non-tui.sock",
    token: "test-token",
    env: {},
  });
  bridge.register();
  await assert.rejects(() => pi.emit("session_start", { reason: "startup" }), /requires tui mode/);
  assert.equal(bridge.server, null);
});

test("delivers text, native images, and absolute file paths while retaining the manifest", async (t) => {
  const fixture = await setup(t);
  const client = await connect(fixture.socketPath);
  const attachedPath = path.join(fixture.dir, "note.txt");
  await writeFile(attachedPath, "synthetic attachment\n");
  client.socket.write(`${JSON.stringify({
    id: "input-1",
    type: "input",
    sessionId: "synthetic-session-id",
    deliverAs: "steer",
    content: [
      { type: "text", text: "Inspect these synthetic inputs." },
      { type: "image", mediaType: "image/png", data: "aW1hZ2U=" },
    ],
    files: [{ path: attachedPath, name: "note.txt", mediaType: "text/plain" }],
  })}\n`);
  const response = await client.next();
  assert.equal(response.ok, true);
  assert.equal(response.result.dispatched, true);
  assert.deepEqual(fixture.sent[0].options, { deliverAs: "steer" });
  assert.deepEqual(fixture.sent[0].content[1], {
    type: "image",
    mimeType: "image/png",
    data: "aW1hZ2U=",
  });
  assert.match(fixture.sent[0].content[2].text, /note\.txt/);
  assert.equal(fixture.appended.length, 1);

  client.socket.destroy();
  const reattached = await connect(fixture.socketPath);
  t.after(() => reattached.socket.destroy());
  assert.deepEqual(reattached.ready.files, [
    { path: attachedPath, name: "note.txt", mediaType: "text/plain" },
  ]);

  reattached.socket.write(`${JSON.stringify({
    id: "input-2",
    type: "input",
    sessionId: "synthetic-session-id",
    deliverAs: "followUp",
    content: "No relative paths.",
    files: [{ path: "relative.txt" }],
  })}\n`);
  const rejected = await reattached.next();
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /must be absolute/);
});

test("restores a persisted file manifest from native session entries", async (t) => {
  const fixture = await setup(t, {
    entries: [{
      type: "custom",
      customType: "stranger-agents-session-bridge-files",
      data: { files: [{ path: "/tmp/session-owned/restored.txt" }] },
    }],
  });
  const client = await connect(fixture.socketPath);
  t.after(() => client.socket.destroy());
  assert.deepEqual(client.ready.files, [{ path: "/tmp/session-owned/restored.txt" }]);
});

test("publishes only submitted input and assistant text, never thought or tool payloads", async (t) => {
  const fixture = await setup(t);
  const client = await connect(fixture.socketPath);
  t.after(() => client.socket.destroy());

  await fixture.emit("input", {
    text: "synthetic prompt",
    source: "interactive",
    images: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }],
  });
  assert.deepEqual(await client.next(), {
    type: "input",
    source: "interactive",
    deliverAs: null,
    text: "synthetic prompt",
    images: [{ mimeType: "image/png", bytes: 5 }],
  });

  await fixture.emit("message_update", {
    message: { role: "assistant", timestamp: 100 },
    assistantMessageEvent: { type: "thinking_delta", delta: "private reasoning" },
  });
  await fixture.emit("message_update", {
    message: { role: "assistant", timestamp: 100 },
    assistantMessageEvent: { type: "text_delta", delta: "Public progress" },
  });
  assert.deepEqual(await client.next(), {
    type: "output_delta",
    messageId: "100",
    text: "Public progress",
  });

  await fixture.emit("message_end", {
    message: {
      role: "assistant",
      timestamp: 100,
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "private reasoning" },
        { type: "text", text: "Public final" },
        { type: "toolCall", name: "bash", arguments: { secret: true } },
      ],
    },
  });
  assert.deepEqual(await client.next(), {
    type: "output",
    phase: "commentary",
    messageId: "100",
    text: "Public final",
  });

  await fixture.emit("message_end", {
    message: {
      role: "assistant",
      timestamp: 101,
      stopReason: "stop",
      content: [{ type: "text", text: "Completed final" }],
    },
  });
  await fixture.emit("agent_settled");
  assert.deepEqual(await client.next(), {
    type: "output",
    phase: "final",
    messageId: "101",
    text: "Completed final",
    stopReason: "stop",
  });
  assert.deepEqual(await client.next(), { type: "state", state: "idle", pending: false });

  for (const stopReason of ["error", "length", "aborted", "deferred"]) {
    await fixture.emit("agent_start");
    assert.deepEqual(await client.next(), { type: "state", state: "working" });
    await fixture.emit("message_end", {
      message: {
        role: "assistant",
        timestamp: 200,
        stopReason,
        content: [{ type: "text", text: `Not a final: ${stopReason}` }],
      },
    });
    assert.deepEqual(await client.next(), {
      type: "output_status",
      status: stopReason === "aborted" ? "aborted" : "error",
      messageId: "200",
      stopReason,
    });
    await fixture.emit("agent_settled");
    assert.deepEqual(await client.next(), { type: "state", state: "idle", pending: false });
  }
});

test("retains ordered finals across an automatic queued follow-up until agent_settled", async (t) => {
  const fixture = await setup(t);
  const client = await connect(fixture.socketPath);
  t.after(() => client.socket.destroy());

  await fixture.emit("agent_start");
  assert.deepEqual(await client.next(), { type: "state", state: "working" });
  await fixture.emit("message_end", {
    message: { role: "assistant", timestamp: 301, stopReason: "stop",
      content: [{ type: "text", text: "Primary final" }] },
  });

  await fixture.emit("agent_start");
  assert.deepEqual(await client.next(), { type: "state", state: "working" });
  await fixture.emit("message_end", {
    message: { role: "assistant", timestamp: 302, stopReason: "stop",
      content: [{ type: "text", text: "Queued final" }] },
  });
  await fixture.emit("agent_settled");

  assert.deepEqual(await client.next(), {
    type: "output", phase: "final", messageId: "301", text: "Primary final", stopReason: "stop",
  });
  assert.deepEqual(await client.next(), {
    type: "output", phase: "final", messageId: "302", text: "Queued final", stopReason: "stop",
  });
  assert.deepEqual(await client.next(), { type: "state", state: "idle", pending: false });
});

test("supports status and abort and disconnects only on successful switch shutdown", async (t) => {
  const fixture = await setup(t);
  const client = await connect(fixture.socketPath);
  t.after(() => client.socket.destroy());

  client.socket.write(`${JSON.stringify({ id: "status-1", type: "status" })}\n`);
  assert.equal((await client.next()).result.idle, true);
  client.socket.write(`${JSON.stringify({ id: "abort-1", type: "abort", sessionId: "synthetic-session-id" })}\n`);
  assert.equal((await client.next()).ok, true);
  assert.equal(fixture.state.aborts, 1);
  assert.equal(fixture.bridge.generation, 1, "abort invalidates bridge inputs queued before it");

  client.socket.write(`${JSON.stringify({ id: "abort-stale", type: "abort", sessionId: "old-session" })}\n`);
  assert.match((await client.next()).error, /stale_session/);
  assert.equal(fixture.state.aborts, 1);

  client.socket.write(`${JSON.stringify({ id: "abort-1", type: "abort", sessionId: "synthetic-session-id" })}\n`);
  assert.equal((await client.next()).ok, true);
  assert.equal(fixture.state.aborts, 1, "duplicate command id must not repeat the mutation");

  await fixture.emit("session_before_switch", { reason: "resume", targetSessionFile: "/tmp/other.jsonl" });
  client.socket.write(`${JSON.stringify({ id: "status-2", type: "status" })}\n`);
  assert.equal((await client.next()).id, "status-2");

  await fixture.emit("session_shutdown", { reason: "resume", targetSessionFile: "/tmp/other.jsonl" });
  assert.deepEqual(await client.next(), {
    type: "disconnect",
    reason: "session_switch",
    targetSessionFile: "/tmp/other.jsonl",
  });
});

test("invalidates an input still awaiting file validation when the session starts closing", async (t) => {
  const fixture = await setup(t);
  const attachedPath = path.join(fixture.dir, "delayed.txt");
  await writeFile(attachedPath, "synthetic attachment\n");

  let releaseAccess;
  const accessStarted = new Promise((resolve) => {
    fixture.bridge.fs.access = async () => {
      resolve();
      await new Promise((release) => {
        releaseAccess = release;
      });
    };
  });
  const outcome = fixture.bridge.commandOutcome({
    id: "delayed-input",
    type: "input",
    sessionId: "synthetic-session-id",
    deliverAs: "steer",
    content: "Do not dispatch after shutdown.",
    files: [{ path: attachedPath }],
  });
  await accessStarted;
  const abortResponse = await fixture.bridge.commandOutcome({
    id: "abort-delayed-input",
    type: "abort",
    sessionId: "synthetic-session-id",
  });
  assert.equal(abortResponse.ok, true);
  releaseAccess();

  const response = await outcome;
  assert.equal(response.ok, false);
  assert.match(response.error, /session_closing/);
  assert.equal(fixture.sent.length, 0);
  assert.equal(fixture.state.aborts, 1);
});

test("buffers immediate idle-race inputs until agent_start and preserves delivery order", async (t) => {
  const fixture = await setup(t);
  const input = (id, deliverAs) => fixture.bridge.commandOutcome({
    id,
    type: "input",
    sessionId: "synthetic-session-id",
    deliverAs,
    content: id,
  });

  const first = await input("startup", "steer");
  const bufferedSteer = await input("buffered-steer", "steer");
  const bufferedFollowUp = await input("buffered-followup", "followUp");

  assert.deepEqual(first.result, {
    dispatched: true,
    buffered: false,
    admission: "native_dispatch_requested",
    deliverAs: "steer",
    files: [],
  });
  assert.equal(bufferedSteer.result.dispatched, false);
  assert.equal(bufferedSteer.result.buffered, true);
  assert.equal(bufferedFollowUp.result.dispatched, false);
  assert.equal(bufferedFollowUp.result.buffered, true);
  assert.equal(fixture.sent.length, 1, "only the first idle prompt reaches native Pi before startup");
  const status = await fixture.bridge.commandOutcome({ id: "startup-status", type: "status" });
  assert.equal(status.result.startupPending, true);
  assert.equal(status.result.bufferedInputs, 2);

  fixture.state.idle = false;
  await fixture.emit("agent_start");
  assert.deepEqual(fixture.sent.map(({ content, options }) => ({ content, options })), [
    { content: [{ type: "text", text: "startup" }], options: { deliverAs: "steer" } },
    { content: [{ type: "text", text: "buffered-steer" }], options: { deliverAs: "steer" } },
    { content: [{ type: "text", text: "buffered-followup" }], options: { deliverAs: "followUp" } },
  ]);
  assert.equal(fixture.bridge.pendingStartInputs.length, 0);
  assert.equal(fixture.bridge.startupPending, false);
});

test("abort immediately cancels buffered pre-start inputs and latches through agent_start", async (t) => {
  const fixture = await setup(t);
  const input = (id) => fixture.bridge.commandOutcome({
    id,
    type: "input",
    sessionId: "synthetic-session-id",
    deliverAs: "followUp",
    content: id,
  });

  await input("startup-before-abort");
  const buffered = await input("buffered-before-abort");
  assert.equal(buffered.result.buffered, true);
  assert.equal(fixture.bridge.pendingStartInputs.length, 1);

  const aborted = await fixture.bridge.commandOutcome({
    id: "cancel-pending-start",
    type: "abort",
    sessionId: "synthetic-session-id",
  });
  assert.equal(aborted.ok, true);
  assert.equal(fixture.state.aborts, 1);
  assert.equal(fixture.bridge.pendingStartInputs.length, 0);
  assert.equal(fixture.bridge.startupPending, false);
  assert.equal(fixture.bridge.abortOnAgentStart, true);

  fixture.state.idle = false;
  await fixture.emit("agent_start");
  assert.equal(fixture.sent.length, 1, "canceled buffered input must not dispatch after startup");
  assert.equal(fixture.state.aborts, 2, "the authoritative late agent_start must be aborted too");
  assert.equal(fixture.bridge.abortOnAgentStart, false);

  await fixture.emit("agent_start");
  assert.equal(fixture.state.aborts, 2, "the pre-start abort latch is single-use");
});

test("bridge stop cancels buffered pre-start inputs before closing the socket", async (t) => {
  const fixture = await setup(t);
  const input = (id) => fixture.bridge.commandOutcome({
    id,
    type: "input",
    sessionId: "synthetic-session-id",
    deliverAs: "steer",
    content: id,
  });
  await input("startup-before-stop");
  await input("buffered-before-stop");
  assert.equal(fixture.bridge.pendingStartInputs.length, 1);

  await fixture.bridge.stop();
  assert.equal(fixture.bridge.pendingStartInputs.length, 0);
  assert.equal(fixture.bridge.startupPending, false);
  await fixture.emit("agent_start");
  assert.equal(fixture.sent.length, 1);
});

test('tool progress exposes only categories and counts and resets for the next turn', async (t) => {
  const f = await setup(t);
  await f.emit('agent_start');
  await f.emit('tool_execution_start', { toolCallId: 'one', toolName: 'read', args: { path: '/private/secret' } });
  let status = (await f.bridge.commandOutcome({ id: 'progress', type: 'status' })).result;
  assert.equal(status.operationLabel, 'read file');
  assert.deepEqual(status.tools, { read: 1 });
  assert.doesNotMatch(JSON.stringify(status), /private\/secret/);
  await f.emit('tool_execution_end', { toolCallId: 'one', toolName: 'read', result: 'private result' });
  await f.emit('agent_settled');
  status = (await f.bridge.commandOutcome({ id: 'finished', type: 'status' })).result;
  assert.equal(status.operationLabel, undefined);
  assert.ok(status.turnFinishedAt >= status.turnStartedAt);
  assert.deepEqual(status.tools, { read: 1 });
  await f.emit('agent_start');
  assert.deepEqual((await f.bridge.commandOutcome({ id: 'next', type: 'status' })).result.tools, {});
});
