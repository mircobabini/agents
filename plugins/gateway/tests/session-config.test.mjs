import assert from "node:assert/strict";
import { access, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { normalizeLiveSessionsConfig } from "../src/session-bridge/config.mjs";
import { createLiveSessionRuntime } from "../src/session-bridge/runtime.mjs";

function enabled(overrides = {}) {
  return {
    enabled: true,
    workspace: "example",
    allowedUserIds: ["UADMIN1"],
    stateDir: "/tmp/example-live-session-state",
    servers: [{ id: "server-a", session: "named-a", connections: [] }],
    ...overrides,
  };
}

test("disabled runtime returns before creating state paths", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-config-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "must-not-exist");
  const runtime = await createLiveSessionRuntime({
    deployment: { live_sessions: { enabled: false, stateDir } },
  });
  assert.equal(runtime, null);
  await assert.rejects(() => access(stateDir), { code: "ENOENT" });
});

test("config requires explicit private topology and preserves disabled meta", () => {
  const config = normalizeLiveSessionsConfig(enabled());
  assert.equal(config.enabled, true);
  assert.deepEqual(config.meta, { enabled: false });
  assert.throws(() => normalizeLiveSessionsConfig(enabled({ allowedUserIds: [] })), /explicit Slack user IDs/);
  assert.throws(() => normalizeLiveSessionsConfig(enabled({ stateDir: "relative" })), /absolute/);
});

test("config rejects ambiguous duplicate native connections", () => {
  const connection = { harness: "pi", terminalId: "terminal-a", sessionId: "session-a",
    endpoint: "/tmp/pi.sock", token: "synthetic-token-123" };
  assert.throws(() => normalizeLiveSessionsConfig(enabled({ servers: [{
    id: "server-a", session: "named-a", connections: [connection, { ...connection, harness: "codex",
      endpoint: "unix:///tmp/codex.sock" }],
  }] })), /duplicate|ambiguous|repeated|identity|terminal/i);
});

test("config constrains native connection identities", () => {
  const base = { harness: "codex", terminalId: "terminal-a", sessionId: "session-a",
    endpoint: "unix:///tmp/codex.sock" };
  assert.throws(() => normalizeLiveSessionsConfig(enabled({ servers: [{ id: "server-a", session: "named-a",
    connections: [{ ...base, terminalId: "terminal a\ninvalid" }] }] })), /native connection|native identity/i);
  assert.throws(() => normalizeLiveSessionsConfig(enabled({ servers: [{ id: "server-a", session: "named-a",
    connections: [{ ...base, sessionId: "../wrong" }] }] })), /native connection|native identity/i);
});

test("runtime requires an explicit canonical admin before writing state", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-admin-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  for (const person of [undefined, { admin: false, slack_ids: { example: "UADMIN1" } },
    { admin: true, slack_ids: { other: "UADMIN1" } }]) {
    await assert.rejects(createLiveSessionRuntime({ deployment: {
      live_sessions: enabled({ stateDir }), people: { example: person },
    } }), /canonical admin/);
  }
  await assert.rejects(access(stateDir), { code: "ENOENT" });
});

test("runtime starts only for the configured Slack workspace and closes cleanly", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-runtime-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  const runtime = await createLiveSessionRuntime({ deployment: {
    live_sessions: enabled({ stateDir }),
    people: { example: { admin: true, slack_ids: { example: "UADMIN1" } } },
  } });
  t.after(() => runtime.stop());
  assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(stateDir, "bridge.sqlite"))).mode & 0o777, 0o600);
  await runtime.registerSlackWorkspace({ workspace: "other" });
  assert.throws(() => runtime.start(), /did not connect/);
  await runtime.registerSlackWorkspace({ workspace: "example", workspaceId: "TEXAMPLE",
    botUserId: "UBOT", botToken: "synthetic-token", client: { files: {
      info: async () => { throw new Error('Unexpected download'); },
      uploadV2: async () => { throw new Error('Unexpected upload'); },
    } } });
  await assert.rejects(runtime.registerSlackWorkspace({ workspace: "example", workspaceId: "TOTHER" }), /changed identity/);
  runtime.start();
  assert.deepEqual(await runtime.routeInbound({ workspace: "other" }), { handled: false });
});

test("runtime refuses a symlinked database", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-db-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(path.join(root, "missing-target"), path.join(root, "bridge.sqlite"));
  await assert.rejects(createLiveSessionRuntime({ deployment: {
    live_sessions: enabled({ stateDir: root }),
    people: { example: { admin: true, slack_ids: { example: "UADMIN1" } } },
  } }), /symlink/);
  await assert.rejects(access(path.join(root, "missing-target")), { code: "ENOENT" });
});

test('workspace identities cannot be reused in another workspace or faked by the caller', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-workspaces-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = await createLiveSessionRuntime({ deployment: {
    live_sessions: enabled({ stateDir: root, workspaces: { first: { allowedUserIds: ['UONE'] }, second: { allowedUserIds: ['UTWO'] } } }),
    people: { admin: { admin: true, slack_ids: { first: 'UONE', second: 'UTWO' } } },
  } });
  t.after(() => runtime.stop());
  const client = { files: { info: async () => {}, uploadV2: async () => {} } };
  for (const [workspace, workspaceId] of [['first', 'TFIRST'], ['second', 'TSECOND']]) {
    await runtime.registerSlackWorkspace({ workspace, workspaceId, client, botToken: "synthetic-token" });
  }
  runtime.start();
  const input = { workspace: 'second', event: { workspaceId: 'TSECOND', userId: 'UONE', channelId: 'DADMIN', ts: '1788000000.000001', isDm: true, text: '!session list' }, identity: { canonicalAdmin: true }, io: { postMessage: async () => {} } };
  // Not an admin in this workspace: the command is ordinary chat here, never a session action.
  assert.deepEqual(await runtime.routeInbound(input), { handled: false });
  await assert.rejects(runtime.routeInbound({ ...input, event: { ...input.event, workspaceId: 'TFIRST' } }), /mismatch/);
});

test('spawn is opt-in and needs cwd roots when enabled', () => {
  assert.equal(normalizeLiveSessionsConfig(enabled({ stateDir: '/tmp/x' })).spawn.enabled, false);
  assert.throws(() => normalizeLiveSessionsConfig(enabled({ stateDir: '/tmp/x', spawn: { enabled: true } })), /cwdRoots/);
  const on = normalizeLiveSessionsConfig(enabled({ stateDir: '/tmp/x', spawn: { enabled: true, cwdRoots: ['/home/botley'] } })).spawn;
  assert.equal(on.enabled, true);
  assert.deepEqual(on.cwdRoots, ['/home/botley']);
});
