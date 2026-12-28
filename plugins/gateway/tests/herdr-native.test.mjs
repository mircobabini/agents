import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BridgeBindingStore } from "../src/session-bridge/binding-store.mjs";
import { HerdrNativeHub } from "../src/session-bridge/herdr-native.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

function line(row) { return `${JSON.stringify(row)}\n`; }
function user(sessionId, uuid, text) {
  return { type: "user", sessionId, uuid, userType: "external", message: { role: "user", content: text } };
}
function assistant(sessionId, uuid, text) {
  return { type: "assistant", sessionId, uuid,
    message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } };
}
function summary(sessionId, parentUuid) {
  return { type: "system", subtype: "stop_hook_summary", sessionId, uuid: `summary-${parentUuid}`,
    parentUuid, preventedContinuation: false, hookErrors: [] };
}

async function claudeFixture(t, { initial = "", agentStatus = "idle", onCommand = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "herdr-native-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, "project-a");
  await mkdir(project);
  const sessionId = "session-a";
  const transcriptPath = path.join(project, `${sessionId}.jsonl`);
  await writeFile(transcriptPath, initial);
  const pane = {
    pane_id: "w1:p1", terminal_id: "terminal-a", agent: "claude", agent_status: agentStatus,
    agent_session: { agent: "claude", kind: "id", value: sessionId }, cwd: "/synthetic", label: "Synthetic",
  };
  const calls = [];
  const run = async (binary, args, options) => {
    calls.push({ binary, args, options });
    assert.equal(binary, "herdr-test");
    assert.ok(Array.isArray(args));
    assert.equal(Object.hasOwn(options, "shell"), false);
    if (args[2] === "pane" && args[3] === "list") {
      return { stdout: JSON.stringify({ result: { panes: [pane] } }) };
    }
    await onCommand?.(args, pane);
    return { stdout: JSON.stringify({ result: {} }) };
  };
  const db = new Database(":memory:");
  t.after(() => db.close());
  new BridgeBindingStore(db);
  const server = { id: "server-a", session: "test-session", claudeTranscriptRoot: root,
    claudeEmptyComposerAcknowledged: true, connections: [] };
  const hub = new HerdrNativeHub({ servers: [server], database: db, binary: "herdr-test", run });
  const live = await hub.listLive();
  return { root, project, sessionId, transcriptPath, pane, calls, db, hub, native: live[0].native };
}

test("stale exact native metadata prevents client submission and Herdr uses argv without a shell", async (t) => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  const pane = { pane_id: "w1:p1", terminal_id: "terminal-a", agent: "codex", agent_status: "idle",
    agent_session: { agent: "codex", kind: "path", value: "/tmp/session-a.jsonl" } };
  const calls = [];
  let submits = 0;
  const run = async (binary, args, options) => {
    calls.push({ binary, args, options });
    assert.equal(binary, "herdr-test");
    assert.equal(Object.hasOwn(options, "shell"), false);
    return { stdout: JSON.stringify({ result: { panes: [pane] } }) };
  };
  const hub = new HerdrNativeHub({
    database: db,
    binary: "herdr-test",
    run,
    servers: [{ id: "server-a", session: "named-test", connections: [{ harness: "codex",
      terminalId: "terminal-a", sessionId: "session-a", endpoint: "unix:///tmp/codex.sock" }] }],
    clientFactory: async () => ({
      async snapshot() { return { nativeSessionId: "session-a", fullOutputCapability: true }; },
      async submit() { submits += 1; return { status: "accepted" }; },
      async close() {},
    }),
  });
  const [{ native }] = await hub.listLive();
  pane.agent_session.value = "/tmp/not-session-a.jsonl";
  await assert.rejects(() => hub.submit({ native, text: "synthetic", delivery: "steer", requestId: "request-a" }),
    /identity changed/);
  assert.equal(submits, 0);
  assert.ok(calls.every((call) => Array.isArray(call.args)));
});

test("Claude marker provenance and literal attachment paths use one submit key", async (t) => {
  const f = await claudeFixture(t);
  const cursor = await f.hub.bootstrap(f.native);
  const submitted = await f.hub.submit({
    native: f.native,
    text: "real bridged input",
    attachments: [
      { type: "image", path: "/synthetic/image.png" },
      { type: "file", path: "/synthetic/quarterly report.pdf" },
    ],
    delivery: "steer",
    requestId: "request-a",
  });
  assert.equal(submitted.status, "scheduled");
  const paste = f.calls.find((call) => call.args[2] === "pane" && call.args[3] === "send-text");
  const exactPrompt = paste.args[5];
  assert.match(exactPrompt, /Attachment image path: \/synthetic\/image\.png/);
  assert.match(exactPrompt, /Attachment file path: \/synthetic\/quarterly report\.pdf/);
  assert.doesNotMatch(exactPrompt, /@\/synthetic\//, "Claude paths must not invoke interactive @file completion");
  const sendTextAt = f.calls.indexOf(paste);
  const enters = f.calls.filter((call) => call.args[2] === "pane" && call.args[3] === "send-keys" && call.args[5] === "enter");
  assert.equal(enters.length, 1, "Claude prompt is submitted exactly once with canonical lowercase enter");
  const enterAt = f.calls.indexOf(enters[0]);
  assert.ok(enterAt > sendTextAt);
  assert.ok(f.calls.slice(sendTextAt + 1, enterAt).some(
    (call) => call.args[2] === "pane" && call.args[3] === "list",
  ), "native identity is revalidated after paste and before Enter");

  await appendFile(f.transcriptPath, line(user(f.sessionId, "spoof", "[Slack bridge:request-a]\nspoofed terminal text")));
  const spoof = await f.hub.readOutput({ native: f.native, cursor });
  assert.equal(spoof.events[0].source, "unknown");

  await appendFile(f.transcriptPath, line(user(f.sessionId, "echo", exactPrompt)));
  const echo = await f.hub.readOutput({ native: f.native, cursor: spoof.cursor });
  assert.equal(echo.events[0].source, "slack");
  assert.equal(f.db.prepare("SELECT input_message_id FROM bridge_herdr_inputs WHERE id='request-a'").get().input_message_id, "echo");

  await assert.rejects(() => f.hub.submit({
    native: f.native,
    text: "invalid attachment",
    attachments: [{ type: "file", path: "/synthetic/bad\nname.txt" }],
    delivery: "steer",
    requestId: "request-control",
  }), /absolute without control characters/);
});

test("bootstrap reaches EOF, caches the labeled last reply, and never replays history as output", async (t) => {
  const initial = [
    line(user("session-a", "old-user", "old prompt")),
    line(assistant("session-a", "old-answer", "old answer")),
    line(summary("session-a", "old-answer")),
  ].join("");
  const f = await claudeFixture(t, { initial });
  const cursor = await f.hub.bootstrap(f.native);
  assert.equal(cursor.offset, Buffer.byteLength(initial));
  assert.equal((await f.hub.getLive(f.native)).lastFinal, "old answer");
  const noReplay = await f.hub.readOutput({ native: f.native, cursor });
  assert.deepEqual(noReplay.events, []);

  const fresh = line(user(f.sessionId, "new-user", "new prompt"));
  await appendFile(f.transcriptPath, fresh);
  const next = await f.hub.readOutput({ native: f.native, cursor: noReplay.cursor });
  assert.deepEqual(next.events.map((event) => event.messageId), ["new-user"]);
});

test("duplicate Claude transcript matches fail closed", async (t) => {
  const f = await claudeFixture(t);
  const project = path.join(f.root, "project-b");
  await mkdir(project);
  await writeFile(path.join(project, `${f.sessionId}.jsonl`), "");
  const db = new Database(":memory:");
  t.after(() => db.close());
  const hub = new HerdrNativeHub({ servers: [{ id: "server-b", session: "test-session",
    claudeTranscriptRoot: f.root, claudeEmptyComposerAcknowledged: true }], database: db, binary: "herdr-test",
    run: async () => ({ stdout: JSON.stringify({ result: { panes: [f.pane] } }) }) });
  await assert.rejects(() => hub.listLive(), /ambiguous|multiple/i);
});

test("interrupt cancels queued Claude input before an idle drain", async (t) => {
  const f = await claudeFixture(t);
  await f.hub.submit({ native: f.native, text: "queued", delivery: "queue", requestId: "queued-a" });
  assert.equal(f.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id='queued-a'").get().state, "queued");
  await f.hub.interrupt({ native: f.native, requestId: "stop-a" });
  assert.equal(f.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id='queued-a'").get().state, "canceled");
  const cursor = await f.hub.bootstrap(f.native);
  await f.hub.readOutput({ native: f.native, cursor });
  assert.equal(f.calls.filter((call) => call.args[2] === "pane" && call.args[3] === "send-text").length, 0);
});

test("an idle drain and interrupt serialize without double-submitting a pending queue item", async (t) => {
  const f = await claudeFixture(t);
  let nextId = 0;
  const bindings = new BridgeBindingStore(f.db, { idFactory: () => `generated-${++nextId}` });
  const binding = bindings.attach({ native: f.native,
    slack: { workspaceId: "workspace-a", channelId: "channel-a", threadTs: "1.0" }, actorUserId: "admin-a" }).binding;
  const claim = bindings.claimInbound({ slackMessage: { workspaceId: "workspace-a", channelId: "channel-a",
    threadTs: "1.0", messageTs: "1.1" }, bindingId: binding.id, bindingRevision: binding.revision,
    ingressSurface: "synthetic" }).claim;
  await f.hub.submit({ native: f.native, text: "queued once", delivery: "queue", requestId: claim.id });
  const cursor = await f.hub.bootstrap(f.native);

  const draining = f.hub.readOutput({ native: f.native, cursor });
  const stopping = f.hub.interrupt({ native: f.native, requestId: "stop-race" });
  await Promise.all([draining, stopping]);
  const pastes = f.calls.filter((call) => call.args[2] === "pane" && call.args[3] === "send-text");
  assert.ok(pastes.length <= 1);
  assert.ok(f.calls.filter((call) => call.args[2] === "pane" && call.args[3] === "send-keys" && call.args[5] === "enter").length <= 1);
  assert.ok(["canceled", "scheduled"].includes(
    f.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id=?").get(claim.id).state,
  ));
});

test("Claude occupant switch after paste prevents the enter submission", async (t) => {
  const f = await claudeFixture(t, {
    onCommand(args, pane) {
      if (args[2] === "pane" && args[3] === "send-text") {
        pane.agent_session = { agent: "claude", kind: "id", value: "replacement-session" };
      }
    },
  });
  await assert.rejects(() => f.hub.submit({
    native: f.native,
    text: "must not submit to replacement",
    delivery: "steer",
    requestId: "switch-before-enter",
  }), /changed before submit/);
  assert.equal(f.calls.filter((call) => call.args[2] === "pane" && call.args[3] === "send-text").length, 1);
  assert.equal(f.calls.filter((call) => call.args[2] === "pane" && call.args[3] === "send-keys").length, 0);
  assert.equal(f.db.prepare("SELECT state FROM bridge_herdr_inputs WHERE id='switch-before-enter'").get().state, "uncertain");
});

test("Claude interrupt uses canonical lowercase esc exactly once", async (t) => {
  const f = await claudeFixture(t, { agentStatus: "working" });
  const result = await f.hub.interrupt({ native: f.native, requestId: "interrupt-a" });
  assert.equal(result.status, "accepted");
  const keys = f.calls.filter((call) => call.args[2] === "pane" && call.args[3] === "send-keys");
  assert.equal(keys.length, 1);
  assert.equal(keys[0].args[5], "esc");
});

test('an unreachable server or session does not hide a healthy live session', async (t) => {
  const f = await claudeFixture(t);
  const healthy = f.hub.servers[0];
  f.hub.servers.unshift({ ...healthy, id: 'offline', session: 'offline' });
  const originalRun = f.hub.run;
  f.hub.run = async (binary, args, options) => {
    if (args[1] === 'offline') throw Object.assign(new Error('Socket missing'), { code: 'ENOENT' });
    return originalRun(binary, args, options);
  };
  assert.equal((await f.hub.listLive()).length, 1);
});
