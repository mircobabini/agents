import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { BridgeBindingStore } from "../src/session-bridge/binding-store.mjs";
import { HerdrNativeHub } from "../src/session-bridge/herdr-native.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const native = { serverId: "server-a", terminalId: "terminal-a", nativeSessionId: "session-a" };

function fixture(t, { status = "working", oldInputTable = false, harness = "codex", herdrLag = false } = {}) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  if (oldInputTable) db.exec(`CREATE TABLE bridge_herdr_inputs (
    id TEXT PRIMARY KEY, native_key TEXT NOT NULL, text TEXT NOT NULL,
    state TEXT NOT NULL, created_at INTEGER NOT NULL, input_message_id TEXT
  )`);
  let id = 0;
  const bindings = new BridgeBindingStore(db, { idFactory: () => `id-${++id}` });
  const binding = bindings.attach({ native, slack: {
    workspaceId: "workspace-a", channelId: "channel-a", threadTs: "1.0",
  }, actorUserId: "admin-a" }).binding;
  const pane = { pane_id: "w1:p1", terminal_id: native.terminalId, agent: harness,
    agent_status: status, agent_session: { agent: harness, kind: "path", value: `/tmp/${native.nativeSessionId}.jsonl` } };
  const calls = [];
  const outputs = [];
  let nativeActive = status === "working";
  const client = {
    async snapshot() { return { fullOutputCapability: true, capabilities: ["steer", "queue", "interrupt_current"],
      ...(harness === "codex" ? { activeTurnId: nativeActive ? "turn-live" : null, thread: { status: { type: nativeActive ? "active" : "idle" } } }
        : { idle: !nativeActive, pending: nativeActive }) }; },
    async bootstrap() { return { offset: 0 }; },
    async readOutput() { return { alive: true, events: outputs.splice(0), cursor: { offset: 1 }, snapshot: {} }; },
    async submit(input) { calls.push(["submit", input]); nativeActive = true; if (!herdrLag) pane.agent_status = "working";
      return harness === "codex" ? { status: "accepted", result: { turn: { id: "turn-live" } } }
        : { status: "scheduled", dispatched: true }; },
    async interrupt(input) { calls.push(["interrupt", input]); nativeActive = false; pane.agent_status = "idle";
      return harness === "codex" ? { status: "accepted" } : { status: "scheduled" }; },
    async close() {},
  };
  const run = async () => ({ stdout: JSON.stringify({ result: { panes: [pane] } }) });
  const hub = new HerdrNativeHub({ servers: [{ id: native.serverId, session: "isolated-test",
    connections: [{ harness, terminalId: native.terminalId, sessionId: native.nativeSessionId,
      endpoint: "unix:///tmp/synthetic.sock" }] }], database: db, binary: "herdr-test", run,
    clientFactory: async () => client });

  function claim(messageTs) {
    return bindings.claimInbound({ slackMessage: { workspaceId: "workspace-a", channelId: "channel-a",
      threadTs: "1.0", messageTs }, bindingId: binding.id, bindingRevision: binding.revision,
    ingressSurface: "synthetic" }).claim;
  }
  return { db, bindings, binding, pane, client, calls, outputs, hub, claim,
    settle() { nativeActive = false; pane.agent_status = "idle"; } };
}

test("migrates an existing input ledger with durable payload storage", (t) => {
  const f = fixture(t, { oldInputTable: true });
  const columns = f.db.prepare("PRAGMA table_info(bridge_herdr_inputs)").all().map((column) => column.name);
  assert.ok(columns.includes("payload_json"));
});

test("Codex queue is durable, attachment-preserving, and drains one item as a normal start", async (t) => {
  const f = fixture(t);
  await f.hub.listLive();
  const first = f.claim("1.1");
  const second = f.claim("1.2");
  const attachment = { type: "file", path: "/safe/session/files/example.txt", name: "example.txt" };
  assert.equal((await f.hub.submit({ native, text: "first", attachments: [attachment], delivery: "queue",
    requestId: first.id })).status, "accepted");
  assert.equal((await f.hub.submit({ native, text: "second", delivery: "queue", requestId: second.id })).status, "accepted");
  assert.equal(f.calls.length, 0);
  assert.deepEqual(JSON.parse(f.db.prepare("SELECT payload_json FROM bridge_herdr_inputs WHERE id=?").get(first.id).payload_json),
    { text: "first", attachments: [attachment] });

  f.settle();
  await f.hub.readOutput({ native, cursor: null });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][0], "submit");
  assert.equal(f.calls[0][1].delivery, "steer");
  assert.deepEqual(f.calls[0][1].attachments, [attachment]);
  assert.equal(f.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id=?").get(first.id).state, "scheduled");
  assert.equal(f.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id=?").get(second.id).state, "queued");
  assert.equal(f.calls.some(([, input]) => input.delivery === "queue"), false);
});

test("Codex stop atomically cancels local follow-ups and interrupts only the active turn", async (t) => {
  const f = fixture(t);
  await f.hub.listLive();
  const queued = f.claim("2.1");
  await f.hub.submit({ native, text: "do not run", delivery: "queue", requestId: queued.id });
  const live = await f.hub.getLive(native);
  assert.ok(live.capabilities.includes("interrupt"));
  assert.equal(live.capabilities.includes("interrupt_current"), false);
  const result = await f.hub.interrupt({ native, requestId: "stop-1" });
  assert.equal(result.status, "accepted");
  assert.equal(f.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id=?").get(queued.id).state, "canceled");
  assert.deepEqual(f.calls, [["interrupt", { requestId: "stop-1", cancelQueued: false }]]);
  await f.hub.readOutput({ native, cursor: null });
  assert.equal(f.calls.filter(([kind]) => kind === "submit").length, 0);
});

test("Codex input provenance requires native request ID, tuple, exact text, and scheduled state", async (t) => {
  const f = fixture(t, { status: "idle" });
  await f.hub.listLive();
  const exact = f.claim("3.1");
  await f.hub.submit({ native, text: "known text", delivery: "steer", requestId: exact.id });
  f.outputs.push(
    { type: "input", messageId: "input-exact", text: "known text", source: "unknown", clientUserMessageId: exact.id },
    { type: "input", messageId: "input-spoof", text: "different", source: "unknown", clientUserMessageId: exact.id },
    { type: "input", messageId: "input-terminal", text: "terminal", source: "terminal" },
  );
  const result = await f.hub.readOutput({ native, cursor: null });
  assert.deepEqual(result.events.map((event) => event.source), ["slack", "unknown", "terminal"]);
  assert.equal(f.db.prepare("SELECT input_message_id FROM bridge_herdr_inputs WHERE id=?").get(exact.id).input_message_id,
    "input-exact");
});

test("output read revalidates live identity before draining", async (t) => {
  const f = fixture(t);
  await f.hub.listLive();
  const queued = f.claim("4.1");
  await f.hub.submit({ native, text: "must stay queued", delivery: "queue", requestId: queued.id });
  f.client.readOutput = async () => {
    f.pane.agent_session.value = "/tmp/replacement-session.jsonl";
    f.pane.agent_status = "idle";
    return { alive: true, events: [], cursor: { offset: 1 }, snapshot: {} };
  };
  const result = await f.hub.readOutput({ native, cursor: null });
  assert.equal(result.alive, false);
  assert.equal(f.calls.length, 0);
  assert.equal(f.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id=?").get(queued.id).state, "queued");
});

test("invalid queued Codex attachments fail before creating a ledger row", async (t) => {
  const f = fixture(t);
  await f.hub.listLive();
  const queued = f.claim("5.1");
  await assert.rejects(f.hub.submit({ native, text: "bad", attachments: [{ type: "file", path: "relative.txt" }],
    delivery: "queue", requestId: queued.id }), /attachment/);
  assert.equal(f.db.prepare("SELECT * FROM bridge_herdr_inputs WHERE id=?").get(queued.id), undefined);
});

test("Pi bridge queue is also gateway-owned and never invokes native followUp", async (t) => {
  const f = fixture(t, { harness: "pi" });
  await f.hub.listLive();
  const queued = f.claim("6.1");
  await f.hub.submit({ native, text: "later", delivery: "queue", requestId: queued.id });
  assert.equal(f.calls.length, 0);
  f.settle();
  await f.hub.readOutput({ native, cursor: null });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][0], "submit");
  assert.equal(f.calls[0][1].delivery, "steer");
  assert.equal(f.calls.some(([, input]) => input.delivery === "queue"), false);
});

test("authoritative admission latch blocks a second queue during stale Herdr idle startup", async (t) => {
  const f = fixture(t, { status: "idle", herdrLag: true });
  await f.hub.listLive();
  const direct = f.claim("7.1");
  const queued = f.claim("7.2");
  await f.hub.submit({ native, text: "current", delivery: "steer", requestId: direct.id });
  assert.equal(f.pane.agent_status, "idle", "fixture deliberately preserves stale Herdr idle");
  await f.hub.submit({ native, text: "follow-up", delivery: "queue", requestId: queued.id });
  assert.equal(f.calls.filter(([kind]) => kind === "submit").length, 1);
  assert.equal(f.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id=?").get(queued.id).state, "queued");
});
