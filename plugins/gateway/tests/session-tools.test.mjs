import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { tool } from "ai";
import { z } from "zod";

import { HerdrNativeHub } from "../src/session-bridge/herdr-native.mjs";
import { BridgeBindingStore } from "../src/session-bridge/binding-store.mjs";
import { createLiveSessionRuntime } from "../src/session-bridge/runtime.mjs";
import { buildSessionTools, sessionToolsEligible, SESSION_TOOL_NAMES } from "../src/session-bridge/tools.mjs";
import { rankSessions } from "../src/session-bridge/session-match.mjs";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const ADMIN = "UADMIN1";
const dmContext = { platform: "slack", workspace: "example", isDM: true, permissionLevel: "admin", userId: ADMIN, channelId: "DADMIN1", bridgeThreadTs: "1788000000.000100" };
const bridge = { toolsAvailable: true, spawnEnabled: true };

test("session tools are only built for admins inside a Slack DM on a local-session gateway", () => {
  assert.ok(sessionToolsEligible(dmContext, bridge));
  assert.deepEqual(Object.keys(buildSessionTools({ tool, z, context: dmContext, sessionBridge: bridge })).sort(), [...SESSION_TOOL_NAMES].sort());
  for (const context of [
    { ...dmContext, isDM: false, channelId: "CPUBLIC1" },
    { ...dmContext, permissionLevel: "owner" },
    { ...dmContext, platform: "discord" },
    { ...dmContext, replyingAs: { userId: "U_HELPER", name: "Helper" } },
  ]) assert.deepEqual(buildSessionTools({ tool, z, context, sessionBridge: bridge }), {});
  assert.deepEqual(buildSessionTools({ tool, z, context: dmContext, sessionBridge: { toolsAvailable: false } }), {});
  assert.deepEqual(buildSessionTools({ tool, z, context: dmContext, sessionBridge: null }), {});
  assert.ok(!("spawn_terminal_session" in buildSessionTools({ tool, z, context: dmContext, sessionBridge: { toolsAvailable: true, spawnEnabled: false } })));
});

test("rankSessions scores harness, title and cwd tokens and leaves order alone without a query", () => {
  const sessions = [
    { handle: "a", harness: "pi", summary: "π - botley", cwd: "/home/botley" },
    { handle: "b", harness: "claude", summary: "Acme affiliates PR review", cwd: "/home/botley/repos/acme-affiliates" },
    { handle: "c", harness: "codex", summary: "videogen", cwd: "/home/botley/tools/media-cli" },
  ];
  assert.deepEqual(rankSessions(sessions, "").map((s) => s.handle), ["a", "b", "c"]);
  const ranked = rankSessions(sessions, "the claude session we were working on the affiliates PR in");
  assert.equal(ranked[0].handle, "b");
  assert.ok(ranked[0].score > ranked[1].score);
});

test("hub.spawn opens a tab, starts the agent with model args, and closes the tab if start fails", async (t) => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  new BridgeBindingStore(db);
  const calls = [];
  let failStart = false;
  const run = async (binary, args) => {
    calls.push(args.slice(2));
    if (args[2] === "tab" && args[3] === "create") return { stdout: JSON.stringify({ result: { root_pane: { pane_id: "w1:p9", terminal_id: "term_new", tab_id: "w1:t9" }, tab: { tab_id: "w1:t9" } } }) };
    if (args[2] === "agent" && args[3] === "start" && failStart) throw new Error("not ready");
    return { stdout: JSON.stringify({ result: { type: "ok" } }) };
  };
  const hub = new HerdrNativeHub({ servers: [{ id: "server-a", session: "named-a", connections: [] }], database: db, binary: "herdr-test", run });
  const spawned = await hub.spawn({ kind: "claude", model: "claude-fable-5-1", cwd: "/home/botley", label: "Review PR" });
  assert.equal(spawned.terminalId, "term_new");
  assert.deepEqual(calls[0], ["tab", "create", "--cwd", "/home/botley", "--label", "Review PR", "--no-focus"]);
  assert.deepEqual(calls[1].slice(0, 7), ["agent", "start", "Review PR", "--kind", "claude", "--pane", "w1:p9"]);
  assert.deepEqual(calls[1].slice(-3), ["--", "--model", "claude-fable-5-1"]);
  await hub.spawn({ kind: "codex", model: "gpt-5.6", cwd: "/home/botley" });
  assert.deepEqual(calls.at(-1).slice(-3), ["--", "-m", "gpt-5.6"]);
  await hub.spawn({ kind: "pi", cwd: "/home/botley" });
  assert.ok(!calls.at(-1).includes("--"), "no agent args without a model");
  await assert.rejects(hub.spawn({ kind: "bash", cwd: "/home/botley" }), /Unsupported/);
  await assert.rejects(hub.spawn({ kind: "pi", model: "x; rm -rf /", cwd: "/home/botley" }), /Invalid model/);
  await assert.rejects(hub.spawn({ kind: "pi", cwd: "relative" }), /absolute/);
  failStart = true;
  await assert.rejects(hub.spawn({ kind: "pi", cwd: "/home/botley" }), /not ready/);
  assert.deepEqual(calls.at(-1), ["tab", "close", "w1:t9"]);
});

async function runtimeFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-tools-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcripts = path.join(root, "transcripts", "project");
  await mkdir(transcripts, { recursive: true });
  await writeFile(path.join(transcripts, "sess-b.jsonl"), "");
  await writeFile(path.join(transcripts, "sess-a.jsonl"), "");
  const panes = [
    { pane_id: "w1:p1", terminal_id: "term_a", agent: "claude", agent_status: "idle", cwd: "/home/botley/tools/media-cli", terminal_title_stripped: "videogen hailuo fixes", agent_session: { agent: "claude", kind: "id", value: "sess-a" } },
    { pane_id: "w1:p2", terminal_id: "term_b", agent: "claude", agent_status: "working", cwd: "/home/botley/repos/acme-affiliates", terminal_title_stripped: "Affiliates PR review", agent_session: { agent: "claude", kind: "id", value: "sess-b" } },
  ];
  const calls = [];
  const run = async (binary, args) => {
    calls.push(args.slice(2));
    if (args[2] === "pane" && args[3] === "list") return { stdout: JSON.stringify({ result: { panes } }) };
    if (args[2] === "pane" && args[3] === "get") return { stdout: JSON.stringify({ result: { pane: panes[0] } }) };
    if (args[2] === "tab" && args[3] === "create") {
      panes.push({ pane_id: "w1:p3", terminal_id: "term_c", agent: "claude", agent_status: "idle", cwd: "/home/botley", terminal_title_stripped: "new", agent_session: { agent: "claude", kind: "id", value: "sess-c" } });
      return { stdout: JSON.stringify({ result: { root_pane: { pane_id: "w1:p3", terminal_id: "term_c", tab_id: "w1:t3" }, tab: { tab_id: "w1:t3" } } }) };
    }
    return { stdout: JSON.stringify({ result: { type: "ok" } }) };
  };
  const posts = [];
  const client = { chat: { postMessage: async (m) => { posts.push(m); return { ts: `1788000001.${String(posts.length).padStart(6, "0")}` }; } }, files: { info: async () => {}, uploadV2: async () => {} } };
  const runtime = await createLiveSessionRuntime({ run, deployment: {
    live_sessions: { enabled: true, stateDir: path.join(root, "state"), binary: "herdr-test", humanName: "Alex",
      workspaces: { example: { allowedUserIds: [ADMIN] } },
      servers: [{ id: "server-a", session: "named-a", claudeTranscriptRoot: path.join(root, "transcripts"), claudeEmptyComposerAcknowledged: true, connections: [] }],
      spawn: { enabled: true, cwdRoots: ["/home/botley"], defaultCwd: "/home/botley" } },
    people: { alex: { admin: true, slack_ids: { example: ADMIN } } },
  } });
  t.after(() => runtime.stop());
  await runtime.registerSlackWorkspace({ workspace: "example", workspaceId: "TEXAMPLE", client, botToken: "synthetic-token", botUserId: "UBOT" });
  runtime.start();
  await writeFile(path.join(transcripts, "sess-c.jsonl"), "");
  return { runtime, posts, calls, panes };
}

test("runtime tool methods list ranked sessions, keep numbered load working, and connect through the ingress path", async (t) => {
  const { runtime, posts } = await runtimeFixture(t);
  assert.equal(runtime.toolsAvailable, true);
  const target = { workspace: "example", userId: ADMIN, channelId: "DADMIN1", threadTs: "1788000000.000100" };
  const listed = await runtime.listSessions({ ...target, query: "the claude session about the affiliates PR" });
  assert.equal(listed[0].title, "Affiliates PR review");
  assert.equal(listed[0].n, 1);
  assert.equal(listed[0].cwd, "/home/botley/repos/acme-affiliates");
  assert.equal(listed[0].state, "working");
  // The ranked order is what `session load 1` now refers to in this thread.
  const numbered = await runtime.routeInbound({ workspace: "example", identity: {}, io: { postMessage: async (m) => { posts.push(m); return { ts: "1788000002.000001" }; } },
    event: { workspaceId: "TEXAMPLE", channelId: "DADMIN1", ts: "1788000000.000200", threadTs: "1788000000.000100", userId: ADMIN, isDm: true, text: "session load 1", attachments: [] } });
  assert.equal(numbered.disposition, "loaded");
  assert.equal(numbered.binding.native.nativeSessionId, "sess-b");
  await runtime.detachSession(target);

  const connected = await runtime.connectSession({ ...target, threadTs: "1788000000.000300", handle: listed[1].handle });
  assert.equal(connected.disposition, "loaded");
  assert.equal(connected.binding.native.nativeSessionId, "sess-a");
  assert.ok(posts.some((m) => /Synced thread connected/.test(m.text)));
  const sent = await runtime.sendToSession({ ...target, threadTs: "1788000000.000300", text: "hello from slack" });
  assert.ok(["delivered", "scheduled"].includes(sent.disposition), sent.disposition);
  const detached = await runtime.detachSession({ ...target, threadTs: "1788000000.000300" });
  assert.equal(detached.disposition, "detached");
});

test("runtime tool methods fail closed for non-admins, other workspaces, and non-DM channels", async (t) => {
  const { runtime } = await runtimeFixture(t);
  await assert.rejects(runtime.listSessions({ workspace: "example", userId: "UOTHER", channelId: "DX", threadTs: null }), /canonical admins/);
  await assert.rejects(runtime.listSessions({ workspace: "other", userId: ADMIN, channelId: "DX", threadTs: null }), /not configured/);
  await assert.rejects(runtime.connectSession({ workspace: "example", userId: ADMIN, channelId: "CPUBLIC1", threadTs: null, handle: "abc" }), /direct messages/);
  await assert.rejects(runtime.connectSession({ workspace: "example", userId: ADMIN, channelId: "DADMIN1", threadTs: null, handle: "../x" }), /Invalid session handle/);
  await assert.rejects(runtime.spawnSession({ workspace: "example", userId: ADMIN, channelId: "DADMIN1", threadTs: null, kind: "pi", cwd: "/etc" }), /outside the allowed roots/);
});

test("runtime spawnSession starts the agent, waits for discovery, and can connect the thread", async (t) => {
  const { runtime, calls } = await runtimeFixture(t);
  const result = await runtime.spawnSession({ workspace: "example", userId: ADMIN, channelId: "DADMIN1", threadTs: "1788000000.000900", kind: "claude", model: "claude-fable-5-1", connect: true });
  assert.equal(result.discovered, true);
  assert.equal(result.spawned.cwd, "/home/botley");
  assert.ok(calls.some((c) => c[0] === "agent" && c[1] === "start" && c.includes("claude-fable-5-1")));
  assert.equal(result.connection.disposition, "loaded");
  assert.equal(result.connection.binding.native.nativeSessionId, "sess-c");
});

test("prompt tells admins where the session tools work", () => {
  const base = { identity: { assistant_name: "Botley" }, deployment: { name: "test" } };
  const acl = { tools: { enabled: true, allow: ["list_terminal_sessions"] } };
  const dm = buildSystemPromptParts({ config: { ...base, __sessionBridge: bridge }, acl, context: { ...dmContext, userName: "Alex" }, profile: null, memories: [], history: [] }).dynamic;
  assert.match(dm, /call list_terminal_sessions first/);
  const channel = buildSystemPromptParts({ config: { ...base, __sessionBridge: bridge }, acl, context: { ...dmContext, isDM: false, channelId: "CPUBLIC1", userName: "Alex" }, profile: null, memories: [], history: [] }).dynamic;
  assert.match(channel, /only work in your DM/);
  const unavailable = buildSystemPromptParts({ config: { ...base, __sessionBridge: { toolsAvailable: false, unavailableNotice: "Use the Acme DM." } }, acl, context: { ...dmContext, userName: "Alex" }, profile: null, memories: [], history: [] }).dynamic;
  assert.match(unavailable, /not available from this gateway.*Use the Acme DM/);
  const none = buildSystemPromptParts({ config: base, acl, context: { ...dmContext, userName: "Alex" }, profile: null, memories: [], history: [] }).dynamic;
  assert.doesNotMatch(none, /only work in your DM|call list_terminal_sessions|not available from this gateway/);
});
