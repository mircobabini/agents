import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  CodexAppServerAdapter,
  codexInputItems,
  codexWebSocketUrl,
} from "../src/session-bridge/adapters/codex-app-server.mjs";

class FakeWebSocket extends EventEmitter {
  static instances = [];
  static responder = () => null;

  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 1;
    this.sent = [];
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.emit("open"));
  }

  send(raw) {
    const request = JSON.parse(raw);
    this.sent.push(request);
    const response = FakeWebSocket.responder(request);
    if (response) queueMicrotask(() => this.emit("message", Buffer.from(JSON.stringify(response))));
  }

  close() {
    this.readyState = 3;
    queueMicrotask(() => this.emit("close"));
  }

  serverMessage(message) {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }
}

function responseFor(request) {
  const thread = {
    id: "thread-live",
    sessionId: "session-live",
    canAcceptDirectInput: true,
    status: { type: "idle" },
  };
  const results = {
    initialize: { userAgent: "codex-test" },
    "thread/loaded/list": { data: ["thread-live", "thread-other"], nextCursor: null },
    "thread/list": { data: [thread, { ...thread, id: "thread-other" }], nextCursor: null },
    "thread/resume": { thread },
    "thread/read": { thread },
    "turn/start": { turn: { id: "turn-start", status: "inProgress" } },
    "turn/steer": { turnId: "turn-active" },
    "thread/queue/add": { queuedSubmission: { id: "queue-1" } },
    "turn/interrupt": {},
  };
  return Object.hasOwn(results, request.method) ? { id: request.id, result: results[request.method] } : null;
}

function adapter() {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.responder = responseFor;
  return new CodexAppServerAdapter({
    endpoint: "unix:///run/user/1000/codex.sock",
    WebSocketImpl: FakeWebSocket,
    requestTimeoutMs: 100,
  });
}

test("Codex Unix transport uses the /rpc websocket without compression", async () => {
  const instance = adapter();
  await instance.connect();
  const socket = FakeWebSocket.instances[0];
  assert.equal(socket.url, "ws+unix:///run/user/1000/codex.sock:/rpc");
  assert.equal(socket.options.perMessageDeflate, false);
  assert.equal(socket.sent[0].method, "initialize");
  assert.equal(socket.sent[1].method, "initialized");
  await instance.close();
});

test("discovery intersects app-server loaded threads with live Herdr ids", async () => {
  const instance = adapter();
  await instance.connect();
  const sessions = await instance.discover({
    allowedSessionIds: ["thread-live", "thread-stale"],
    cwd: "/worktree",
  });
  assert.deepEqual(sessions.map(({ id }) => id), ["thread-live"]);
  await instance.close();
});

test("attach rejects historical or unapproved sessions before resume", async () => {
  const instance = adapter();
  await instance.connect();
  await assert.rejects(
    instance.attach("thread-other", { allowedSessionIds: ["thread-live"] }),
    /not allowed/,
  );
  await assert.rejects(
    instance.attach("thread-stale", { allowedSessionIds: ["thread-stale"] }),
    /not currently loaded/,
  );
  const methods = FakeWebSocket.instances[0].sent.map(({ method }) => method);
  assert.equal(methods.includes("thread/resume"), false);
  await instance.close();
});

test("start, steer, queue, and interrupt preserve native precondition ids", async () => {
  const instance = adapter();
  await instance.connect();
  await instance.attach("thread-live", { allowedSessionIds: ["thread-live"] });
  await instance.submit("thread-live", { text: "start", expectedSessionId: "session-live" });
  await instance.submit("thread-live", {
    text: "steer",
    mode: "steer",
    expectedTurnId: "turn-active",
    clientUserMessageId: "msg-steer",
    expectedSessionId: "session-live",
  });
  await instance.submit("thread-live", {
    text: "later",
    mode: "queue",
    clientUserMessageId: "msg-queue",
    expectedSessionId: "session-live",
  });
  await instance.interrupt("thread-live", { turnId: "turn-active", expectedSessionId: "session-live" });

  const requests = FakeWebSocket.instances[0].sent;
  assert.equal(requests.find(({ method }) => method === "turn/steer").params.expectedTurnId, "turn-active");
  assert.equal(requests.find(({ method }) => method === "thread/queue/add").params.clientUserMessageId, "msg-queue");
  assert.equal(requests.find(({ method }) => method === "turn/interrupt").params.turnId, "turn-active");
  await assert.rejects(
    instance.submit("thread-live", { text: "unsafe", mode: "steer", expectedSessionId: "session-live" }),
    /expectedTurnId/,
  );
  await instance.close();
});

test("native image and file references map without embedding host paths in events", () => {
  assert.deepEqual(
    codexInputItems("inspect", [
      { type: "image", path: "/tmp/probe.png" },
      { type: "file", path: "/worktree/notes.txt" },
    ]),
    [
      { type: "text", text: "inspect", text_elements: [] },
      { type: "localImage", path: "/tmp/probe.png" },
      { type: "mention", name: "notes.txt", path: "/worktree/notes.txt" },
    ],
  );
  assert.equal(codexInputItems(undefined, [{ type: "image", path: "/tmp/probe.png" }])[0].text, "Please inspect the attached input.");
});

test("event projection exposes public text and sanitized tool starts only", async () => {
  const instance = adapter();
  await instance.connect();
  await instance.attach("thread-live", { allowedSessionIds: ["thread-live"] });
  const events = [];
  const unsubscribe = instance.subscribe("thread-live", (event) => events.push(event));
  const socket = FakeWebSocket.instances[0];
  const envelope = (method, params) => socket.serverMessage({ method, params, emittedAtMs: 10 });

  envelope("item/started", {
    threadId: "thread-live",
    turnId: "turn-1",
    item: { type: "userMessage", id: "user-1", content: [{ type: "localImage", path: "/secret/image.png" }] },
  });
  envelope("item/started", {
    threadId: "thread-live",
    turnId: "turn-1",
    item: { type: "commandExecution", id: "tool-1", command: "printenv SECRET", aggregatedOutput: "secret" },
  });
  envelope("item/started", {
    threadId: "thread-live",
    turnId: "turn-1",
    item: { type: "reasoning", id: "thought-1", content: ["private"] },
  });
  envelope("item/commandExecution/terminalInteraction", {
    threadId: "thread-live",
    turnId: "turn-1",
    itemId: "tool-1",
    stdin: "secret input",
  });
  envelope("item/started", {
    threadId: "thread-live",
    turnId: "turn-1",
    item: { type: "agentMessage", id: "assistant-1", phase: "final_answer", text: "" },
  });
  envelope("item/agentMessage/delta", {
    threadId: "thread-live",
    turnId: "turn-1",
    itemId: "assistant-1",
    delta: "safe",
  });
  envelope("item/completed", {
    threadId: "thread-live",
    turnId: "turn-1",
    item: { type: "agentMessage", id: "assistant-1", phase: "final_answer", text: "safe" },
  });

  assert.deepEqual(events.map(({ type }) => type), ["submitted_input", "tool_start", "final_delta", "final"]);
  assert.deepEqual(events[0].content, [{ type: "image" }]);
  assert.equal(events[1].label, "command");
  assert.equal(JSON.stringify(events).includes("SECRET"), false);
  assert.equal(JSON.stringify(events).includes("/secret"), false);
  unsubscribe();
  await instance.close();
});

test("endpoint validation is fail closed", () => {
  assert.equal(codexWebSocketUrl("ws://127.0.0.1:4500"), "ws://127.0.0.1:4500/rpc");
  assert.throws(() => codexWebSocketUrl("/tmp/codex.sock"), /must use/);
  assert.throws(() => codexWebSocketUrl("unix://relative.sock"), /must be absolute/);
});

test("native close and unload notifications invalidate stale attachments", async () => {
  const instance = adapter();
  await instance.connect();
  await instance.attach("thread-live", { allowedSessionIds: ["thread-live"] });
  FakeWebSocket.instances[0].serverMessage({
    method: "thread/status/changed",
    params: { threadId: "thread-live", status: { type: "notLoaded" } },
  });
  await assert.rejects(
    instance.submit("thread-live", { text: "stale", expectedSessionId: "session-live" }),
    /not attached/,
  );
  await instance.close();
});

test("concurrent connects initialize a single socket", async () => {
  const instance = adapter();
  await Promise.all([instance.connect(), instance.connect(), instance.connect()]);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(FakeWebSocket.instances[0].sent.filter(({ method }) => method === "initialize").length, 1);
  await instance.close();
});

test("timed-out connections are closed and a later connect initializes afresh", async () => {
  class HangingSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 0;
    }
    terminate() {
      this.readyState = 3;
      this.emit("close");
    }
  }
  const instance = new CodexAppServerAdapter({
    endpoint: "unix:///tmp/synthetic.sock",
    WebSocketImpl: HangingSocket,
    requestTimeoutMs: 10,
  });
  const pending = instance.connect();
  const first = instance.socket;
  await assert.rejects(pending, /connection timed out/);
  assert.equal(first.readyState, 3);
  assert.equal(instance.socket, null);
  assert.equal(instance.initialized, false);
  instance.WebSocketImpl = FakeWebSocket;
  FakeWebSocket.responder = responseFor;
  await instance.connect();
  assert.equal(instance.initialized, true);
  first.emit("close");
  assert.equal(instance.initialized, true);
  await instance.close();
});

test("malformed JSON frames report transport errors without crashing the event loop", async () => {
  const instance = adapter();
  await instance.connect();
  const errors = [];
  instance.on("transport_error", (error) => errors.push(error));
  const socket = FakeWebSocket.instances[0];
  for (const frame of [null, [], { method: "turn/started", params: null }]) {
    assert.doesNotThrow(() => socket.serverMessage(frame));
  }
  assert.equal(errors.length, 3);
  await instance.close();
});
