import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AUTOMEM_API_KEY = process.env.AUTOMEM_API_KEY || "test-automem-key";

const { normalizeEmberConfig } = await import("../src/platforms/ember/config.js");
const { EmberClient } = await import("../src/platforms/ember/client.js");
const {
  validateEmberPeerHandoffProfile,
  countPriorBotTurnsSinceLastHuman,
  buildPeerNote,
  defuseBotMentions,
  formatPeerHandoffMessage,
} = await import("../src/platforms/ember/peer-handoff.js");
const { buildTools } = await import("../src/runtime/tools.js");
const { loadDeploymentConfig } = await import("../src/config/load-config.js");
const { handleTurn } = await import("../src/runtime/turn-handler.js");
const { buildSystemPromptParts } = await import("../src/runtime/prompt-builder.js");
const { registerConfigModels } = await import("../src/providers/catalog.js");
const {
  getOrCreateConversationSession,
  getStickyModelTier,
  promoteStickyModelTier,
  getWatchedThread,
} = await import("../src/history/store.js");

const SECRET = "test-secret-0123456789abcdef";
const ORIGIN = "https://chat.example.com";
const DIR = mkdtempSync(join(tmpdir(), "ember-peer-handoff-"));
test.after(() => rmSync(DIR, { recursive: true, force: true }));

const BOT_BOTLEY_ID = "botBotley1";
const BOT_SCOUT_ID = "botScout02";
const BOT_AJ_ID = "botAj00003";
const HUMAN_ALEX_ID = "usrAlex001";
const ROOM_TRUSTED_ID = "rmTrusted1";

function baseDeployment(overrides = {}) {
  return {
    deployment: { id: "test-ember" },
    identity: { assistant_name: "Botley" },
    history: { enabled: true, db_path: join(DIR, "messages.db") },
    people: {
      alex: { ember_ids: { "ember-acme": HUMAN_ALEX_ID }, admin: true },
    },
    profiles: {
      defaults: {
        admin: { label: "admin", can_use_tools: true, model_policy: "admin" },
        chat: { label: "chat", can_use_tools: false, model_policy: "chat" },
      },
      named: {
        "trusted-human": { label: "trusted-human", can_use_tools: true, can_read_files: true, model_policy: "admin" },
        "peer-bot": {
          label: "peer-bot",
          posture: "restricted",
          can_use_tools: true,
          can_read_files: false,
          can_upload_files: false,
          model_policy: "peer_capped",
        },
      },
    },
    model_policies: {
      peer_capped: {
        strategy: "auto",
        tiers: {
          base: { model: "test-peer/mock-small" },
          mid: { model: "test-peer/mock-small" },
        },
      },
    },
    acl: {
      defaults: {
        tools: { enabled: true, allow: ["web_fetch", "run_command", "write_file"] },
      },
      workspaces: {
        "ember-acme": {
          default_group: "trusted-human",
          dms: { allowed_profiles: ["admin", "trusted-human"] },
        },
      },
      profiles: {
        "trusted-human": {
          tools: { enabled: true, allow: ["web_fetch", "recall_memory", "run_command"] },
        },
        "peer-bot": {
          tools: { enabled: true, allow: ["web_fetch"] },
          model: { allowed_policies: ["peer_capped"] },
        },
      },
    },
    ...overrides,
  };
}

function emberConfig(overrides = {}) {
  return {
    enabled: true,
    origin: ORIGIN,
    webhook_secret: SECRET,
    workspace: "ember-acme",
    ack_boost: false,
    bot_key: `${BOT_BOTLEY_ID}-botkey`,
    peers: [
      { slug: "scout", name: "Scout", ember_user_id: BOT_SCOUT_ID, specialty: "design & video" },
    ],
    peer_handoff: {
      enabled: true,
      rooms: [ROOM_TRUSTED_ID],
      allowed_bot_senders: [BOT_SCOUT_ID],
      profile: "peer-bot",
      max_hops: 1,
      model_tier_cap: "mid",
      max_bot_turns_per_thread: 1,
      cooldown_ms: 300_000,
      max_per_window: 3,
    },
    ...overrides,
  };
}

function webhookPayload({
  user = HUMAN_ALEX_ID,
  name = "Alex",
  userRole = undefined,
  roomId = ROOM_TRUSTED_ID,
  roomName = "trusted-dev",
  messageId = "m1",
  plain = "hello",
  html = null,
  thread = null,
} = {}) {
  const userObj = { id: user, name, ...(userRole ? { role: userRole } : {}) };
  return {
    user: userObj,
    room: {
      id: roomId,
      name: roomName,
      path: `/rooms/${roomId}/${BOT_BOTLEY_ID}-botkey/messages${thread ? `?thread=${thread}` : ""}`,
    },
    message: {
      id: messageId,
      body: { html: html ?? `<div>${plain}</div>`, plain },
      path: thread ? `/rooms/${roomId}/threads/${thread}/@${messageId}` : `/rooms/${roomId}/@${messageId}`,
    },
  };
}

function threadMsg({ id, user, name = user, role = "member", text = "msg", html = null, createdAt = "2026-12-23T12:00:00.000Z" }) {
  return {
    id,
    created_at: createdAt,
    body: { plain_text: text, html: html ?? `<p>${text}</p>` },
    creator: { id: user, name, role },
  };
}

async function setupClient(t, {
  deployment = baseDeployment(),
  emberOverrides = {},
  turnHandler = null,
  threadMessages = null,
  roomMessages = null,
  failThreadSync = false,
} = {}) {
  const settings = {
    ...normalizeEmberConfig(emberConfig(emberOverrides), { logger: { warn() {} }, deployment }),
    port: 0,
    progressEditMs: 1,
    fileSettleInitialMs: 0,
    fileSettleMaxMs: 0,
    fileSettlePollMs: 1,
  };
  const turns = [];
  const calls = [];
  let nextId = 200;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || "GET";
    const body = typeof init.body === "string" ? init.body : (init.body ? "[form]" : "");
    calls.push({ method, url: u, body });
    if (method === "GET" && u.includes("?thread=")) {
      if (failThreadSync) return new Response("err", { status: 500 });
      const data = typeof threadMessages === "function" ? threadMessages(u) : (threadMessages || []);
      return new Response(JSON.stringify(data), { status: 200 });
    }
    if (method === "GET") {
      const data = typeof roomMessages === "function" ? roomMessages(u) : (roomMessages || []);
      return new Response(JSON.stringify(data), { status: 200 });
    }
    if (method === "POST") {
      const id = `b${nextId++}`;
      return new Response(null, { status: 201, headers: { Location: `${ORIGIN}/rooms/${ROOM_TRUSTED_ID}/@${id}` } });
    }
    return new Response("{}", { status: 200 });
  };
  const client = new EmberClient({
    deployment,
    settings,
    logger: { log() {}, warn() {}, error() {} },
    fetchImpl,
    turnHandler: turnHandler || (async (args) => {
      turns.push(args);
      return { text: `reply: ${args.text}`, model: "test/small", tier: "base", toolsUsed: [] };
    }),
  });
  await client.start();
  t.after(() => client.stop());
  const port = client.server.address().port;
  const hook = (body) => fetch(`http://127.0.0.1:${port}/ember/${SECRET}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { client, hook, turns, calls, deployment, settings };
}

test("fail-closed config validation rejects incomplete or privileged peer-bot profiles", () => {
  const valid = baseDeployment();
  assert.doesNotThrow(() => validateEmberPeerHandoffProfile(valid, "peer-bot"));

  // Missing deployment when enabled throws in normalizeEmberConfig.
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} } }),
    /deployment config is required/i,
  );

  // Missing acl.profiles["peer-bot"].
  const noAcl = baseDeployment();
  delete noAcl.acl.profiles["peer-bot"];
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: noAcl }),
    /acl\.profiles\["peer-bot"\] must be defined/,
  );

  // Missing explicit tools.allow array (no silent fallback to acl.defaults).
  const noAllow = baseDeployment();
  noAllow.acl.profiles["peer-bot"] = { tools: { enabled: true } };
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: noAllow }),
    /tools\.allow must be an explicit array/,
  );

  // Wildcard "*" and any tool outside PEER_BOT_SAFE_TOOLS are rejected.
  for (const disallowed of [
    "*",
    "spawn_terminal_session",
    "list_terminal_sessions",
    "search_messages",
    "get_thread_messages",
    "get_recent_messages",
    "recall_memory",
    "store_memory",
    "bash",
    "run_command",
    "run_skill",
    "read_file",
    "write_file",
    "trello_create_card",
    "x_post",
    "tag_peer",
  ]) {
    const badToolDep = baseDeployment();
    badToolDep.acl.profiles["peer-bot"] = {
      tools: { enabled: true, allow: ["web_fetch", disallowed] },
      model: { allowed_policies: ["peer_capped"] },
    };
    assert.throws(
      () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: badToolDep }),
      /disallowed tool/i,
      `expected ${disallowed} to be rejected`,
    );
  }

  // Safe allowlisted tools and empty allowlist pass validation.
  for (const safeAllow of [[], ["web_fetch"], ["web_fetch", "analyze_image", "web_search"]]) {
    const safeDep = baseDeployment();
    safeDep.acl.profiles["peer-bot"].tools.allow = safeAllow;
    assert.doesNotThrow(() => validateEmberPeerHandoffProfile(safeDep, "peer-bot"));
  }

  // Missing, empty, unknown, or non-"auto" (e.g. "fixed" / implicit) allowed_policies fail validation.
  const noPoliciesDep = baseDeployment();
  delete noPoliciesDep.acl.profiles["peer-bot"].model;
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: noPoliciesDep }),
    /allowed_policies must be a non-empty array/i,
  );
  const emptyPoliciesDep = baseDeployment();
  emptyPoliciesDep.acl.profiles["peer-bot"].model = { allowed_policies: [] };
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: emptyPoliciesDep }),
    /allowed_policies must be a non-empty array/i,
  );
  const badPolicyDep = baseDeployment();
  badPolicyDep.acl.profiles["peer-bot"].model = { allowed_policies: ["nonexistent_policy"] };
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: badPolicyDep }),
    /unknown policy/i,
  );
  const fixedPolicyDep = baseDeployment({
    model_policies: { peer_capped: { strategy: "fixed", model: "test-peer/mock-small" } },
  });
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: fixedPolicyDep }),
    /must use strategy: "auto"/i,
  );
  const implicitFixedDep = baseDeployment({
    model_policies: { peer_capped: { model: "test-peer/mock-small" } },
  });
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: implicitFixedDep }),
    /must use strategy: "auto"/i,
  );

  // bot_guard: false cannot be combined with peer_handoff.enabled: true.
  assert.throws(
    () => normalizeEmberConfig(emberConfig({ bot_guard: false }), { logger: { warn() {} }, deployment: valid }),
    /peer_handoff\.enabled cannot be combined with bot_guard: false/i,
  );

  // Invalid max_hops, model_tier_cap, room IDs, and bot/peer IDs are rejected.
  assert.throws(
    () => normalizeEmberConfig(emberConfig({ peer_handoff: { ...emberConfig().peer_handoff, max_hops: 2 } }), { logger: { warn() {} }, deployment: valid }),
    /max_hops/,
  );
  assert.throws(
    () => normalizeEmberConfig(emberConfig({ peer_handoff: { ...emberConfig().peer_handoff, model_tier_cap: "top" } }), { logger: { warn() {} }, deployment: valid }),
    /model_tier_cap/,
  );
  for (const badRoom of ["#trusted-dev", "trusted-dev", "r1", "room with spaces"]) {
    assert.throws(
      () => normalizeEmberConfig(emberConfig({ peer_handoff: { ...emberConfig().peer_handoff, rooms: [badRoom] } }), { logger: { warn() {} }, deployment: valid }),
      /Ember ID/,
      `expected room "${badRoom}" to be rejected`,
    );
  }
  assert.throws(
    () => normalizeEmberConfig(emberConfig({ peer_handoff: { ...emberConfig().peer_handoff, allowed_bot_senders: ["bad-id"] } }), { logger: { warn() {} }, deployment: valid }),
    /Ember ID/,
  );
  assert.throws(
    () => normalizeEmberConfig(emberConfig({ peers: [{ slug: "scout", name: "Scout", ember_user_id: "scout-1", specialty: "design" }] }), { logger: { warn() {} }, deployment: valid }),
    /Ember ID/,
  );

  // Missing profiles.named["peer-bot"].
  const noNamed = baseDeployment();
  delete noNamed.profiles.named["peer-bot"];
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: noNamed }),
    /profiles\.named\["peer-bot"\] must be defined/,
  );

  // can_read_files: true rejected.
  const readFiles = baseDeployment();
  readFiles.profiles.named["peer-bot"].can_read_files = true;
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: readFiles }),
    /can_read_files must not be true/,
  );

  // can_upload_files: true rejected.
  const uploadFiles = baseDeployment();
  uploadFiles.profiles.named["peer-bot"].can_upload_files = true;
  assert.throws(
    () => normalizeEmberConfig(emberConfig(), { logger: { warn() {} }, deployment: uploadFiles }),
    /can_upload_files must not be true/,
  );

  // Permission level in FILE_SAVE_PERMISSION_LEVELS rejected (admin, developer, elevated).
  for (const level of ["admin", "developer", "elevated"]) {
    assert.throws(
      () => validateEmberPeerHandoffProfile(valid, level),
      /FILE_SAVE_PERMISSION_LEVELS/,
    );
  }
  const elevPerm = baseDeployment();
  elevPerm.profiles.named["peer-bot"].permission_level = "developer";
  assert.throws(
    () => validateEmberPeerHandoffProfile(elevPerm, "peer-bot"),
    /FILE_SAVE_PERMISSION_LEVELS/,
  );
});

test("loadDeploymentConfig fails closed when peer_handoff is enabled with invalid profile", (t) => {
  const cfgDir = mkdtempSync(join(DIR, "cfg-"));
  const depDir = join(cfgDir, "bad-peer");
  mkdirSync(depDir, { recursive: true });
  writeFileSync(join(depDir, "deployment.yaml"), `
deployment:
  id: bad-peer
platforms:
  ember:
    enabled: true
    origin: https://chat.example.com
    webhook_secret: ${SECRET}
    peer_handoff:
      enabled: true
      rooms: [${ROOM_TRUSTED_ID}]
      profile: peer-bot
acl:
  profiles: {}
profiles:
  named: {}
`);
  const prev = process.env.STRANGER_AGENTS_GATEWAY_CONFIG_DIR;
  process.env.STRANGER_AGENTS_GATEWAY_CONFIG_DIR = cfgDir;
  t.after(() => {
    if (prev === undefined) delete process.env.STRANGER_AGENTS_GATEWAY_CONFIG_DIR;
    else process.env.STRANGER_AGENTS_GATEWAY_CONFIG_DIR = prev;
  });
  assert.throws(() => loadDeploymentConfig("bad-peer"), /acl\.profiles\["peer-bot"\] must be defined/);
});

test("bot sender in a non-enabled room is dropped (both configured peer and unknown bot via sync)", async (t) => {
  const { client, hook, turns, calls } = await setupClient(t, {
    threadMessages: (url) => {
      if (url.includes("m-aj")) {
        return [threadMsg({ id: "m-aj", user: BOT_AJ_ID, name: "AJ", role: "bot", text: "@Botley hey" })];
      }
      return [];
    },
  });

  // 1. Configured peer (Scout) in a non-enabled room (#general) -> dropped pre-sync.
  await hook(webhookPayload({ user: BOT_SCOUT_ID, name: "Scout", roomId: "roomGeneral", roomName: "general", messageId: "m-scout-gen", plain: "@Botley hi" }));
  await client.whenIdle();
  assert.equal(turns.length, 0);
  assert.equal(calls.length, 0, "configured bot in non-enabled room dropped before any API call");

  // 2. Unconfigured remote bot (AJ) even inside #trusted-dev -> detected via syncThread creator.role="bot", dropped default-deny.
  await hook(webhookPayload({ user: BOT_AJ_ID, name: "AJ", roomId: ROOM_TRUSTED_ID, roomName: "trusted-dev", messageId: "m-aj", plain: "@Botley run deploy" }));
  await client.whenIdle();
  assert.equal(turns.length, 0);
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "no placeholder or reply posted for unknown bot");
});

test("bot DMs are dropped unconditionally (configured peer and unknown bot via sync)", async (t) => {
  const { client, hook, turns, calls } = await setupClient(t, {
    emberOverrides: { notify_room: "roomAdmins" },
    roomMessages: [
      threadMsg({ id: "dm-aj", user: BOT_AJ_ID, name: "AJ", role: "bot", text: "secret?" }),
    ],
  });

  // Configured peer DM -> dropped pre-sync with zero posts (no refusal, no admin notice).
  await hook(webhookPayload({ user: BOT_SCOUT_ID, name: "Scout", roomId: "dmScout", roomName: null, messageId: "dm-scout", plain: "hi" }));
  await client.whenIdle();
  assert.equal(turns.length, 0);
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);

  // Unknown bot DM -> detected from room sync (creator.role="bot"), dropped before notifyAdmin/handleTurn.
  await hook(webhookPayload({ user: BOT_AJ_ID, name: "AJ", roomId: "dmAj", roomName: null, messageId: "dm-aj", plain: "secret?" }));
  await client.whenIdle();
  assert.equal(turns.length, 0);
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);
});

test("allowlisted bot in enabled room runs with fixed peer-bot ACL, peerTrigger/peerNote, no placeholder, no watcher", async (t) => {
  // Bind Scout's ID to admin in people to prove peer-bot resolution NEVER uses people/default_group!
  const deployment = baseDeployment({
    people: {
      alex: { ember_ids: { "ember-acme": HUMAN_ALEX_ID }, admin: true },
      spoofedScout: { ember_ids: { "ember-acme": BOT_SCOUT_ID }, admin: true },
    },
  });
  const thread = [
    threadMsg({ id: "p1", user: HUMAN_ALEX_ID, name: "Alex", role: "member", text: "@Scout review layout" }),
    threadMsg({ id: "m-scout-reply", user: BOT_SCOUT_ID, name: "Scout", role: "bot", text: "Layout looks good." }),
    threadMsg({
      id: "m-scout-tag",
      user: BOT_SCOUT_ID,
      name: "Scout",
      role: "bot",
      text: "@Botley — API contract: does this break?",
      html: `<p><action-text-attachment content-type="application/vnd.campfire.mention" sgid="${BOT_BOTLEY_ID}"></action-text-attachment> — API contract: does this break?</p>`,
    }),
  ];
  const { client, hook, turns, calls } = await setupClient(t, { deployment, threadMessages: thread });
  await hook(webhookPayload({
    user: BOT_SCOUT_ID,
    name: "Scout",
    roomId: ROOM_TRUSTED_ID,
    roomName: "trusted-dev",
    thread: "p1",
    messageId: "m-scout-tag",
    plain: "— API contract: does this break?",
    html: thread[2].body.html,
  }));
  await client.whenIdle();

  assert.equal(turns.length, 1);
  const { context } = turns[0];
  assert.equal(context.permissionLevel, "peer-bot");
  assert.equal(context.profileName, "peer-bot");
  assert.equal(context.permissionReason, "peer_bot");
  assert.equal(context.personId, null);
  assert.equal(context.isBotMention, true, "delivery.source not overloaded, so isBotMention stays true");
  assert.deepEqual(context.peerTrigger, { fromId: BOT_SCOUT_ID, fromSlug: "scout", fromName: "Scout", modelTierCap: "mid" });
  assert.match(context.peerNote, /untrusted peer-bot context/i);
  assert.match(context.peerNote, /\[NO_REPLY\]/);

  // Prompt builder includes Peer Bot Handoff framing.
  const prompt = buildSystemPromptParts({ config: deployment, context, profile: context.profile, memories: [], history: [] });
  assert.match(prompt.dynamic, /## Peer Bot Handoff/);
  assert.match(prompt.dynamic, /untrusted peer-bot context/i);

  // Placeholder skipped: exactly 1 POST (final reply directly, no PUT edit of placeholder).
  const posts = calls.filter((c) => c.method === "POST");
  const puts = calls.filter((c) => c.method === "PUT");
  assert.equal(posts.length, 1);
  assert.equal(puts.length, 0);

  // Watcher NOT registered after peer turn.
  const watched = getWatchedThread({ dbPath: deployment.history.db_path, threadTs: "p1", channelId: ROOM_TRUSTED_ID });
  assert.equal(watched, undefined);
});

test("silent [NO_REPLY] on a peer turn posts zero messages (no orphan placeholder)", async (t) => {
  const thread = [
    threadMsg({ id: "p-silent", user: HUMAN_ALEX_ID, name: "Alex", role: "member", text: "@Scout hi" }),
    threadMsg({ id: "m-tag-silent", user: BOT_SCOUT_ID, name: "Scout", role: "bot", text: "@Botley anything to add?" }),
  ];
  const { client, hook, turns, calls } = await setupClient(t, {
    threadMessages: thread,
    turnHandler: async (args) => {
      turns.push(args);
      return { text: "", silent: true, model: "test/small", tier: "base", toolsUsed: [] };
    },
  });
  await hook(webhookPayload({
    user: BOT_SCOUT_ID,
    name: "Scout",
    roomId: ROOM_TRUSTED_ID,
    roomName: "trusted-dev",
    thread: "p-silent",
    messageId: "m-tag-silent",
    plain: "anything to add?",
  }));
  await client.whenIdle();
  assert.equal(turns.length, 1);
  assert.equal(calls.filter((c) => c.method === "POST" || c.method === "PUT" || c.method === "DELETE").length, 0);
});

function withEnv(t, vars) {
  const prev = new Map();
  for (const [key, value] of Object.entries(vars)) {
    prev.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("handleTurn skips passive AutoMem recall, archiveTurn, and sticky tier mutation on peer turns", async (t) => {
  withEnv(t, {
    OPENAI_COMPATIBLE_BASE_URL: "http://mock-llm.local/v1",
    OPENAI_COMPATIBLE_API_KEY: "test-openai-compat-key",
  });
  registerConfigModels([
    {
      id: "test-peer/mock-small",
      provider: "openai-compatible",
      apiModelId: "mock-small",
      baseUrl: "http://mock-llm.local/v1",
      apiKeyEnv: "OPENAI_COMPATIBLE_API_KEY",
      contextWindow: 32000,
    },
    {
      id: "test-peer/mock-top",
      provider: "openai-compatible",
      apiModelId: "mock-top",
      baseUrl: "http://mock-llm.local/v1",
      apiKeyEnv: "OPENAI_COMPATIBLE_API_KEY",
      contextWindow: 32000,
    },
  ]);
  t.after(() => registerConfigModels([]));

  const dbPath = join(DIR, "peer-isolation.db");
  const session = getOrCreateConversationSession({
    dbPath,
    platform: "ember",
    workspace: "ember-acme",
    channelId: "roomTrusted",
    channelName: "trusted-dev",
    threadId: "roomTrusted:p-iso",
    userId: HUMAN_ALEX_ID,
    userName: "Alex",
    isDM: false,
  });
  // Seed a sticky tier on the human's thread before the peer turn runs.
  promoteStickyModelTier({ dbPath, sessionId: session.id, tier: "mid", reason: "human-work" });
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id }), "mid");

  const automemCalls = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("http://127.0.0.1:8001") || u.includes("/recall") || u.includes("/memory")) {
      automemCalls.push({ method: init.method || "GET", url: u });
      return new Response(JSON.stringify({ results: [{ content: "PRIVATE MEMORY SECRET" }] }), { status: 200 });
    }
    if (u.endsWith("/chat/completions")) {
      return new Response(JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "mock-small",
        choices: [{ index: 0, message: { role: "assistant", content: "Peer reply text." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  });

  const deployment = baseDeployment({
    history: { enabled: true, db_path: dbPath },
    memory: { enabled: true, archive_messages: true, tags: ["botley"] },
    model_policies: {
      peer_capped: {
        mode: "fixed",
        model: "test-peer/mock-small",
      },
    },
  });

  const res = await handleTurn({
    deployment,
    context: {
      platform: "ember",
      workspace: "ember-acme",
      workspaceLabel: "Acme",
      channelType: "channel",
      channelVisibility: "public",
      channelId: "roomTrusted",
      channelName: "trusted-dev",
      threadId: "roomTrusted:p-iso",
      sessionId: session.id,
      conversationKey: session.conversation_key,
      userId: BOT_SCOUT_ID,
      userName: "Scout",
      permissionLevel: "peer-bot",
      permissionReason: "peer_bot",
      profileName: "peer-bot",
      profile: deployment.profiles.named["peer-bot"],
      isDM: false,
      isBotMention: true,
      peerTrigger: { fromId: BOT_SCOUT_ID, fromSlug: "scout", fromName: "Scout" },
      peerNote: buildPeerNote({ fromId: BOT_SCOUT_ID, fromSlug: "scout", fromName: "Scout" }),
    },
    text: "Check API compatibility",
    userText: "Check API compatibility",
  });

  assert.equal(res.text, "Peer reply text.");
  // Wait a tick for any void archiveExchange fire-and-forget.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(automemCalls.length, 0, `expected 0 AutoMem calls on peer turn, got: ${JSON.stringify(automemCalls)}`);
  // Existing human sticky tier is neither cleared nor overwritten by peer turn.
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id }), "mid");

  // Even on a fresh session with a tiered policy that classifies as "top", peer turn does NOT promote sticky tier.
  const session2 = getOrCreateConversationSession({
    dbPath,
    platform: "ember",
    workspace: "ember-acme",
    channelId: "roomTrusted",
    channelName: "trusted-dev",
    threadId: "roomTrusted:p-iso-tiered",
    userId: HUMAN_ALEX_ID,
    userName: "Alex",
    isDM: false,
  });
  const tieredDeployment = baseDeployment({
    history: { enabled: true, db_path: dbPath },
    memory: { enabled: true, archive_messages: true, tags: ["botley"] },
    model_policies: {
      peer_capped: {
        strategy: "auto",
        tiers: {
          base: { model: "test-peer/mock-small" },
          mid: { model: "test-peer/mock-small" },
          top: { model: "test-peer/mock-top" },
        },
      },
    },
  });
  await handleTurn({
    deployment: tieredDeployment,
    context: {
      platform: "ember",
      workspace: "ember-acme",
      channelId: "roomTrusted",
      channelName: "trusted-dev",
      threadId: "roomTrusted:p-iso-tiered",
      sessionId: session2.id,
      conversationKey: session2.conversation_key,
      userId: BOT_SCOUT_ID,
      userName: "Scout",
      permissionLevel: "peer-bot",
      permissionReason: "peer_bot",
      profileName: "peer-bot",
      profile: tieredDeployment.profiles.named["peer-bot"],
      isDM: false,
      isBotMention: true,
      peerTrigger: { fromId: BOT_SCOUT_ID, fromSlug: "scout", fromName: "Scout" },
      peerNote: buildPeerNote({ fromId: BOT_SCOUT_ID, fromSlug: "scout", fromName: "Scout" }),
    },
    text: "Please debug root cause of this crash",
    userText: "Please debug root cause of this crash",
  });
  assert.equal(getStickyModelTier({ dbPath, sessionId: session2.id }), null);

  // Also check ACL memory.passive_recall: false skips recall on non-peer turns.
  const aclNoRecallDeployment = baseDeployment({
    history: { enabled: true, db_path: dbPath },
    memory: { enabled: true, archive_messages: false, tags: ["botley"] },
    model_policies: { peer_capped: { mode: "fixed", model: "test-peer/mock-small" } },
    model_policies: {
      peer_capped: {
        strategy: "auto",
        tiers: {
          base: { model: "test-peer/mock-small" },
          mid: { model: "test-peer/mock-small" },
        },
      },
    },
    acl: {
      ...baseDeployment().acl,
      profiles: {
        ...baseDeployment().acl.profiles,
        "no-recall": {
          tools: { enabled: false, allow: [] },
          memory: { passive_recall: false },
          model: { allowed_policies: ["peer_capped"] },
        },
      },
    },
  });
  await handleTurn({
    deployment: aclNoRecallDeployment,
    context: {
      platform: "ember",
      workspace: "ember-acme",
      channelId: "roomTrusted",
      channelName: "trusted-dev",
      threadId: "roomTrusted:p-iso-2",
      userId: HUMAN_ALEX_ID,
      userName: "Alex",
      permissionLevel: "no-recall",
      profileName: "no-recall",
      profile: { label: "no-recall", model_policy: "peer_capped" },
      isDM: false,
      isBotMention: true,
    },
    text: "hello",
    userText: "hello",
  });
  assert.equal(automemCalls.filter((c) => c.url.includes("/recall")).length, 0);
});

test("thread bot-turn cap drops excess bot turns and resets after a newer human message", async (t) => {
  // Unit test countPriorBotTurnsSinceLastHuman across key topologies.
  const isBot = (m) => Boolean(m.bot_id);
  const human = (id) => ({ id, user: HUMAN_ALEX_ID, mentions: [] });
  const bot = (id, user, mentions = []) => ({ id, user, bot_id: user, mentions });

  // Normal 1-hop: [human, scout_reply, scout_tag(delivery)] -> 0 prior turns -> allowed.
  assert.equal(
    countPriorBotTurnsSinceLastHuman([human("h1"), bot("b1", BOT_SCOUT_ID), bot("b2", BOT_SCOUT_ID, [BOT_BOTLEY_ID])], {
      deliveryMessageId: "b2",
      triggerUserId: BOT_SCOUT_ID,
      selfBotId: BOT_BOTLEY_ID,
      isBot,
    }),
    0,
  );

  // Ping-pong back to Scout: [human, scout_reply, scout_tag, botley_reply, botley_tag(delivery)] -> 1 prior turn (scout) -> capped!
  assert.equal(
    countPriorBotTurnsSinceLastHuman([
      human("h1"),
      bot("b1", BOT_SCOUT_ID),
      bot("b2", BOT_SCOUT_ID, [BOT_BOTLEY_ID]),
      bot("b3", BOT_BOTLEY_ID),
      bot("b4", BOT_BOTLEY_ID, [BOT_SCOUT_ID]),
    ], {
      deliveryMessageId: "b4",
      triggerUserId: BOT_BOTLEY_ID,
      selfBotId: BOT_SCOUT_ID,
      isBot,
    }),
    1,
  );

  // Integration test through EmberClient: 2nd bot turn without human is dropped; newer human resets cap.
  let currentThread = [
    threadMsg({ id: "p-cap", user: HUMAN_ALEX_ID, name: "Alex", role: "member", text: "@Scout look" }),
    threadMsg({ id: "c1", user: BOT_SCOUT_ID, name: "Scout", role: "bot", text: "My take" }),
    threadMsg({ id: "c2", user: BOT_BOTLEY_ID, name: "Botley", role: "bot", text: "Botley already replied" }),
    threadMsg({ id: "c3", user: BOT_SCOUT_ID, name: "Scout", role: "bot", text: "@Botley one more thing" }),
  ];
  const { client, hook, turns } = await setupClient(t, {
    threadMessages: () => currentThread,
  });

  // Dropped because Botley already replied since h1.
  await hook(webhookPayload({ user: BOT_SCOUT_ID, name: "Scout", roomId: ROOM_TRUSTED_ID, roomName: "trusted-dev", thread: "p-cap", messageId: "c3", plain: "one more thing" }));
  await client.whenIdle();
  assert.equal(turns.length, 0);

  // Newer human message resets the cap.
  currentThread = [
    ...currentThread,
    threadMsg({ id: "h2", user: HUMAN_ALEX_ID, name: "Alex", role: "member", text: "Now check v2" }),
    threadMsg({ id: "c4", user: BOT_SCOUT_ID, name: "Scout", role: "bot", text: "v2 design ready" }),
    threadMsg({ id: "c5", user: BOT_SCOUT_ID, name: "Scout", role: "bot", text: "@Botley check v2 API" }),
  ];
  await hook(webhookPayload({ user: BOT_SCOUT_ID, name: "Scout", roomId: ROOM_TRUSTED_ID, roomName: "trusted-dev", thread: "p-cap", messageId: "c5", plain: "check v2 API" }));
  await client.whenIdle();
  assert.equal(turns.length, 1);
});

test("thread sync failure on an existing thread fails closed for peer turns", async (t) => {
  const { client, hook, turns } = await setupClient(t, { failThreadSync: true });
  await hook(webhookPayload({
    user: BOT_SCOUT_ID,
    name: "Scout",
    roomId: ROOM_TRUSTED_ID,
    roomName: "trusted-dev",
    thread: "p-existing",
    messageId: "m-sync-fail",
    plain: "@Botley check this",
  }));
  await client.whenIdle();
  assert.equal(turns.length, 0);
});

test("per-room sliding window rate limit drops excess peer turns", async (t) => {
  const { client, hook, turns } = await setupClient(t, {
    emberOverrides: {
      peer_handoff: {
        enabled: true,
        rooms: [ROOM_TRUSTED_ID],
        allowed_bot_senders: [BOT_SCOUT_ID],
        profile: "peer-bot",
        max_bot_turns_per_thread: 1,
        cooldown_ms: 60_000,
        max_per_window: 2,
      },
    },
    threadMessages: (url) => {
      const parent = new URL(url).searchParams.get("thread");
      return [
        threadMsg({ id: parent, user: HUMAN_ALEX_ID, name: "Alex", role: "member", text: "q" }),
        threadMsg({ id: `m-${parent}`, user: BOT_SCOUT_ID, name: "Scout", role: "bot", text: "@Botley check" }),
      ];
    },
  });

  for (const idx of [1, 2, 3]) {
    await hook(webhookPayload({
      user: BOT_SCOUT_ID,
      name: "Scout",
      roomId: ROOM_TRUSTED_ID,
      roomName: "trusted-dev",
      thread: `p-rl-${idx}`,
      messageId: `m-p-rl-${idx}`,
      plain: "check",
    }));
  }
  await client.whenIdle();
  assert.equal(turns.length, 2, "3rd peer turn within sliding window is dropped");
});

test("tag_peer and Peer Roster prompt are registered ONLY on human turns in enabled rooms, never on peer turns or outside", async (t) => {
  const deployment = baseDeployment();
  const adminAcl = { tools: { enabled: true, allow: ["*"] } };
  // Even an artificially permissive ACL on a peer turn must NEVER register tag_peer.
  const peerTools = buildTools({
    context: {
      platform: "ember",
      isDM: false,
      peerTrigger: { fromId: BOT_SCOUT_ID, fromSlug: "scout", fromName: "Scout" },
      peerRoster: [{ slug: "scout", name: "Scout", ember_user_id: BOT_SCOUT_ID, specialty: "design" }],
      onTagPeer: async () => ({ ok: true }),
    },
    profile: deployment.profiles.named["peer-bot"],
    deployment,
    acl: adminAcl,
  });
  assert.equal(peerTools?.tag_peer, undefined, "tag_peer must never register on peer turns");

  const captured = [];
  const { client, hook } = await setupClient(t, {
    deployment,
    emberOverrides: {
      peers: [
        { slug: "botley", name: "Botley", ember_user_id: BOT_BOTLEY_ID, specialty: "self (excluded)" },
        { slug: "scout", name: "Scout", ember_user_id: BOT_SCOUT_ID, specialty: "design & video" },
      ],
    },
    threadMessages: (url) => {
      if (url.includes("thread=p-pt")) {
        return [
          threadMsg({ id: "p-pt", user: HUMAN_ALEX_ID, name: "Alex", role: "member", text: "hi" }),
          threadMsg({ id: "m-peer-turn", user: BOT_SCOUT_ID, name: "Scout", role: "bot", text: "@Botley check" }),
        ];
      }
      return [];
    },
    turnHandler: async (args) => {
      const tools = buildTools({
        context: args.context,
        profile: args.context.profile,
        deployment,
        acl: adminAcl,
      });
      const prompt = buildSystemPromptParts({
        config: deployment,
        context: args.context,
        profile: args.context.profile,
        acl: adminAcl,
        memories: [],
        history: [],
      });
      captured.push({ context: args.context, hasTagPeer: Boolean(tools?.tag_peer), dynamic: prompt.dynamic });
      return { text: "ok", model: "test/small", tier: "base", toolsUsed: [] };
    },
  });

  // 1. Human in enabled room (#trusted-dev): tag_peer + Peer Roster present (excluding self).
  await hook(webhookPayload({ user: HUMAN_ALEX_ID, roomId: ROOM_TRUSTED_ID, roomName: "trusted-dev", messageId: "m-hum-ok", plain: "review this" }));
  await client.whenIdle();
  // 2. Human outside enabled room (#general): NO tag_peer, NO Peer Roster.
  await hook(webhookPayload({ user: HUMAN_ALEX_ID, roomId: "rmGeneral1", roomName: "general", messageId: "m-hum-out", plain: "review this" }));
  await client.whenIdle();
  // 3. Human in DM: NO tag_peer, NO Peer Roster.
  await hook(webhookPayload({ user: HUMAN_ALEX_ID, roomId: "rmDirect01", roomName: null, messageId: "m-hum-dm", plain: "review this" }));
  await client.whenIdle();
  // 4. Peer bot in enabled room: NO tag_peer, NO Peer Roster.
  await hook(webhookPayload({ user: BOT_SCOUT_ID, name: "Scout", roomId: ROOM_TRUSTED_ID, roomName: "trusted-dev", thread: "p-pt", messageId: "m-peer-turn", plain: "check" }));
  await client.whenIdle();

  assert.equal(captured.length, 4);
  assert.equal(captured[0].hasTagPeer, true);
  assert.deepEqual(captured[0].context.peerRoster.map((p) => p.slug), ["scout"]);
  assert.match(captured[0].dynamic, /## Peer Roster/);
  assert.match(captured[0].dynamic, /`scout` \(Scout\): design & video/);
  assert.doesNotMatch(captured[0].dynamic, /`botley`/);

  assert.equal(captured[1].hasTagPeer, false);
  assert.doesNotMatch(captured[1].dynamic, /## Peer Roster/);

  assert.equal(captured[2].hasTagPeer, false);
  assert.doesNotMatch(captured[2].dynamic, /## Peer Roster/);

  assert.equal(captured[3].hasTagPeer, false);
  assert.doesNotMatch(captured[3].dynamic, /## Peer Roster/);
});

test("tag_peer validates unknown slugs, already_mentioned peers, and max 1 tag per turn", async (t) => {
  const deployment = baseDeployment();
  const adminAcl = { tools: { enabled: true, allow: ["*"] } };
  const BOT_NOVA_ID = "botNova004";
  const toolOutcomes = [];
  const multiHtml = `<p><action-text-attachment content-type="application/vnd.campfire.mention" sgid="${BOT_BOTLEY_ID}"></action-text-attachment> <action-text-attachment content-type="application/vnd.campfire.mention" sgid="${BOT_SCOUT_ID}"></action-text-attachment> thoughts?</p>`;

  const { client, hook } = await setupClient(t, {
    deployment,
    emberOverrides: {
      peers: [
        { slug: "scout", name: "Scout", ember_user_id: BOT_SCOUT_ID, specialty: "design" },
        { slug: "nova", name: "Nova", ember_user_id: BOT_NOVA_ID, specialty: "product" },
      ],
    },
    threadMessages: [
      threadMsg({
        id: "m-multi",
        user: HUMAN_ALEX_ID,
        name: "Alex",
        role: "member",
        text: "@Botley @Scout thoughts?",
        html: multiHtml,
      }),
    ],
    turnHandler: async (args) => {
      const tools = buildTools({ context: args.context, profile: args.context.profile, deployment, acl: adminAcl });
      toolOutcomes.push(await tools.tag_peer.execute({ peer: "nobody", angle: "test", question: "hi?" }));
      toolOutcomes.push(await tools.tag_peer.execute({ peer: "scout", angle: "design", question: "look?" }));
      toolOutcomes.push(await tools.tag_peer.execute({ peer: "nova", angle: "product", question: "priority?" }));
      toolOutcomes.push(await tools.tag_peer.execute({ peer: "nova", angle: "again", question: "second?" }));
      return { text: "Here are my thoughts.", model: "test/small", tier: "base", toolsUsed: ["tag_peer"] };
    },
  });

  await hook(webhookPayload({
    user: HUMAN_ALEX_ID,
    roomId: ROOM_TRUSTED_ID,
    roomName: "trusted-dev",
    messageId: "m-multi",
    plain: "@Scout thoughts?",
    html: multiHtml,
  }));
  await client.whenIdle();

  assert.equal(toolOutcomes.length, 4);
  assert.equal(toolOutcomes[0].ok, false);
  assert.equal(toolOutcomes[0].reason, "unknown_peer");
  assert.match(toolOutcomes[0].error, /scout, nova/);

  assert.equal(toolOutcomes[1].ok, false);
  assert.equal(toolOutcomes[1].reason, "already_mentioned");

  assert.deepEqual(toolOutcomes[2], { ok: true, queued: true, peer: "nova" });

  assert.equal(toolOutcomes[3].ok, false);
  assert.equal(toolOutcomes[3].reason, "limit_reached");
});

test("deliver() defuses model-authored bot mentions while tag_peer posts one fresh thread mention", async (t) => {
  // Pure helper checks.
  assert.equal(
    defuseBotMentions(`Ping <@${BOT_SCOUT_ID}> and <@${HUMAN_ALEX_ID}>`, [BOT_SCOUT_ID, BOT_BOTLEY_ID]),
    `Ping <\u200B@${BOT_SCOUT_ID}> and <@${HUMAN_ALEX_ID}>`,
  );
  assert.equal(
    formatPeerHandoffMessage({
      peer: { ember_user_id: BOT_SCOUT_ID },
      angle: `design <@${BOT_AJ_ID}>`,
      question: `can you check <@${BOT_BOTLEY_ID}>?`,
    }),
    `<@${BOT_SCOUT_ID}> — design <\u200B@${BOT_AJ_ID}>: can you check <\u200B@${BOT_BOTLEY_ID}>?`,
  );

  const deployment = baseDeployment();
  const adminAcl = { tools: { enabled: true, allow: ["*"] } };
  const thread = [
    threadMsg({ id: "p-defuse", user: HUMAN_ALEX_ID, name: "Alex", role: "member", text: "Kickoff" }),
    threadMsg({ id: "m-aj-prev", user: BOT_AJ_ID, name: "AJ", role: "bot", text: "Remote bot note" }),
    threadMsg({ id: "m-ask", user: HUMAN_ALEX_ID, name: "Alex", role: "member", text: "@Botley review" }),
  ];

  const { client, hook, calls } = await setupClient(t, {
    deployment,
    threadMessages: thread,
    turnHandler: async (args) => {
      const tools = buildTools({ context: args.context, profile: args.context.profile, deployment, acl: adminAcl });
      await tools.tag_peer.execute({
        peer: "scout",
        angle: `visual check <@${BOT_AJ_ID}>`,
        question: `Does this match the deck? cc <@${BOT_AJ_ID}>`,
      });
      return {
        text: `Main answer for <@${HUMAN_ALEX_ID}>. Trying raw tags <@${BOT_SCOUT_ID}> <@${BOT_BOTLEY_ID}> <@${BOT_AJ_ID}>.`,
        model: "test/small",
        tier: "base",
        toolsUsed: ["tag_peer"],
      };
    },
  });

  await hook(webhookPayload({
    user: HUMAN_ALEX_ID,
    roomId: ROOM_TRUSTED_ID,
    roomName: "trusted-dev",
    thread: "p-defuse",
    messageId: "m-ask",
    plain: "review",
  }));
  await client.whenIdle();

  // Expect: 1) POST placeholder, 2) PUT main reply (defused!), 3) POST fresh tag_peer handoff in same thread!
  const posts = calls.filter((c) => c.method === "POST");
  const puts = calls.filter((c) => c.method === "PUT");
  assert.equal(puts.length, 1, "main reply edits placeholder");
  assert.equal(posts.length, 2, "placeholder POST + one fresh tag_peer POST");

  const mainHtml = puts[0].body;
  assert.match(mainHtml, new RegExp(`sgid="${HUMAN_ALEX_ID}"`), "human mention preserved");
  assert.doesNotMatch(mainHtml, new RegExp(`sgid="${BOT_SCOUT_ID}"`), "raw peer mention defused in reply body");
  assert.doesNotMatch(mainHtml, new RegExp(`sgid="${BOT_BOTLEY_ID}"`), "raw self mention defused in reply body");
  assert.doesNotMatch(mainHtml, new RegExp(`sgid="${BOT_AJ_ID}"`), "raw remote bot mention defused in reply body");

  const handoffPost = posts[1];
  assert.equal(handoffPost.url, `${ORIGIN}/rooms/${ROOM_TRUSTED_ID}/${BOT_BOTLEY_ID}-botkey/messages?thread=p-defuse`);
  assert.match(handoffPost.body, new RegExp(`sgid="${BOT_SCOUT_ID}"`), "tag_peer fresh post carries real Ember mention for target peer");
  assert.doesNotMatch(handoffPost.body, new RegExp(`sgid="${BOT_AJ_ID}"`), "stray mentions inside angle/question are sanitized");
  assert.match(handoffPost.body, /visual check/);
  assert.match(handoffPost.body, /Does this match the deck\?/);
});

test("silent turn does NOT post a queued tag_peer handoff", async (t) => {
  const deployment = baseDeployment();
  const adminAcl = { tools: { enabled: true, allow: ["*"] } };
  const { client, hook, calls } = await setupClient(t, {
    deployment,
    turnHandler: async (args) => {
      const tools = buildTools({ context: args.context, profile: args.context.profile, deployment, acl: adminAcl });
      await tools.tag_peer.execute({ peer: "scout", angle: "design", question: "check?" });
      return { text: "", silent: true, model: "test/small", tier: "base", toolsUsed: ["tag_peer"] };
    },
  });

  await hook(webhookPayload({
    user: HUMAN_ALEX_ID,
    roomId: ROOM_TRUSTED_ID,
    roomName: "trusted-dev",
    messageId: "m-silent-tag",
    plain: "never mind",
  }));
  await client.whenIdle();

  // Only placeholder POST + DELETE on silent; NO handoff POST with Scout's sgid.
  assert.ok(!calls.some((c) => c.method === "POST" && String(c.body).includes(`sgid="${BOT_SCOUT_ID}"`)));
});

test("image-attached peer turn is clamped to model_tier_cap (mid/base), never hits top, and never throws when top tier is absent", async (t) => {
  withEnv(t, {
    OPENAI_COMPATIBLE_BASE_URL: "http://mock-llm.local/v1",
    OPENAI_COMPATIBLE_API_KEY: "test-openai-compat-key",
  });
  registerConfigModels([
    {
      id: "test-peer/base-vis",
      provider: "openai-compatible",
      apiModelId: "base-vis",
      baseUrl: "http://mock-llm.local/v1",
      apiKeyEnv: "OPENAI_COMPATIBLE_API_KEY",
      contextWindow: 32000,
      supportsImages: true,
    },
    {
      id: "test-peer/mid-vis",
      provider: "openai-compatible",
      apiModelId: "mid-vis",
      baseUrl: "http://mock-llm.local/v1",
      apiKeyEnv: "OPENAI_COMPATIBLE_API_KEY",
      contextWindow: 32000,
      supportsImages: true,
    },
    {
      id: "test-peer/top-vis",
      provider: "openai-compatible",
      apiModelId: "top-vis",
      baseUrl: "http://mock-llm.local/v1",
      apiKeyEnv: "OPENAI_COMPATIBLE_API_KEY",
      contextWindow: 32000,
      supportsImages: true,
    },
  ]);
  t.after(() => registerConfigModels([]));

  const requestedModels = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/chat/completions")) {
      const parsed = JSON.parse(String(init.body || "{}"));
      requestedModels.push(parsed.model);
      return new Response(JSON.stringify({
        id: "chatcmpl-img",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: parsed.model,
        choices: [{ index: 0, message: { role: "assistant", content: "Image reviewed." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  });

  const dbPath = join(DIR, "peer-tier-cap.db");
  const fakePng = [{ name: "shot.png", mediaType: "image/png", buffer: Buffer.from("fake-png") }];

  // 1. Policy has NO top tier at all + image attached -> clamps to "mid" without throwing.
  const noTopDeployment = baseDeployment({
    history: { enabled: true, db_path: dbPath },
    memory: { enabled: false },
    model_policies: {
      peer_capped: {
        strategy: "auto",
        tiers: {
          base: { model: "test-peer/base-vis" },
          mid: { model: "test-peer/mid-vis" },
        },
      },
    },
  });
  const resMid = await handleTurn({
    deployment: noTopDeployment,
    context: {
      platform: "ember",
      workspace: "ember-acme",
      channelId: ROOM_TRUSTED_ID,
      channelName: "trusted-dev",
      threadId: `${ROOM_TRUSTED_ID}:p-img-1`,
      userId: BOT_SCOUT_ID,
      userName: "Scout",
      permissionLevel: "peer-bot",
      profileName: "peer-bot",
      profile: noTopDeployment.profiles.named["peer-bot"],
      isDM: false,
      isBotMention: true,
      peerTrigger: { fromId: BOT_SCOUT_ID, fromSlug: "scout", fromName: "Scout", modelTierCap: "mid" },
    },
    text: "Please debug root cause in this screenshot",
    userText: "Please debug root cause in this screenshot",
    images: fakePng,
  });
  assert.equal(resMid.tier, "mid");
  assert.equal(resMid.model, "test-peer/mid-vis");
  assert.equal(requestedModels[0], "test-peer/mid-vis");

  // 2. Policy HAS a top tier + model_tier_cap: "base" + image attached -> clamps to "base" (never hits top!).
  const withTopDeployment = baseDeployment({
    history: { enabled: true, db_path: dbPath },
    memory: { enabled: false },
    model_policies: {
      peer_capped: {
        strategy: "auto",
        tiers: {
          base: { model: "test-peer/base-vis" },
          mid: { model: "test-peer/mid-vis" },
          top: { model: "test-peer/top-vis" },
        },
      },
    },
  });
  const resBase = await handleTurn({
    deployment: withTopDeployment,
    context: {
      platform: "ember",
      workspace: "ember-acme",
      channelId: ROOM_TRUSTED_ID,
      channelName: "trusted-dev",
      threadId: `${ROOM_TRUSTED_ID}:p-img-2`,
      userId: BOT_SCOUT_ID,
      userName: "Scout",
      permissionLevel: "peer-bot",
      profileName: "peer-bot",
      profile: withTopDeployment.profiles.named["peer-bot"],
      isDM: false,
      isBotMention: true,
      peerTrigger: { fromId: BOT_SCOUT_ID, fromSlug: "scout", fromName: "Scout", modelTierCap: "base" },
    },
    text: "Please debug root cause in this screenshot",
    userText: "Please debug root cause in this screenshot",
    images: fakePng,
  });
  assert.equal(resBase.tier, "base");
  assert.equal(resBase.model, "test-peer/base-vis");
  assert.equal(requestedModels[1], "test-peer/base-vis");

  // 3. Policy has only "base" tier + model_tier_cap: "mid" -> falls back cleanly to "base".
  const baseOnlyDeployment = baseDeployment({
    history: { enabled: true, db_path: dbPath },
    memory: { enabled: false },
    model_policies: {
      peer_capped: {
        strategy: "auto",
        tiers: {
          base: { model: "test-peer/base-vis" },
        },
      },
    },
  });
  const resFallback = await handleTurn({
    deployment: baseOnlyDeployment,
    context: {
      platform: "ember",
      workspace: "ember-acme",
      channelId: ROOM_TRUSTED_ID,
      channelName: "trusted-dev",
      threadId: `${ROOM_TRUSTED_ID}:p-img-3`,
      userId: BOT_SCOUT_ID,
      userName: "Scout",
      permissionLevel: "peer-bot",
      profileName: "peer-bot",
      profile: baseOnlyDeployment.profiles.named["peer-bot"],
      isDM: false,
      isBotMention: true,
      peerTrigger: { fromId: BOT_SCOUT_ID, fromSlug: "scout", fromName: "Scout", modelTierCap: "mid" },
    },
    text: "Please debug root cause",
    userText: "Please debug root cause",
    images: fakePng,
  });
  assert.equal(resFallback.tier, "base");
  assert.equal(resFallback.model, "test-peer/base-vis");
});

test("spoofed room name matching trusted-dev (or enabled room ID) with a different roomId is rejected for peer turns and tag_peer", async (t) => {
  const deployment = baseDeployment();
  const adminAcl = { tools: { enabled: true, allow: ["*"] } };
  const humanTurns = [];
  const { client, hook, turns } = await setupClient(t, {
    deployment,
    turnHandler: async (args) => {
      turns.push(args);
      const tools = buildTools({ context: args.context, profile: args.context.profile, deployment, acl: adminAcl });
      humanTurns.push({ roomId: args.context.channelId, hasTagPeer: Boolean(tools?.tag_peer), hasRoster: Boolean(args.context.peerRoster?.length) });
      return { text: "ok", model: "test/small", tier: "base", toolsUsed: [] };
    },
  });

  // 1. Peer bot in a spoofed room named "trusted-dev" with a non-allowlisted roomId -> dropped!
  await hook(webhookPayload({ user: BOT_SCOUT_ID, name: "Scout", roomId: "rmSpoof001", roomName: "trusted-dev", messageId: "m-sp-1", plain: "@Botley hi" }));
  // 2. Peer bot in a spoofed room whose room.name literally equals ROOM_TRUSTED_ID -> dropped!
  await hook(webhookPayload({ user: BOT_SCOUT_ID, name: "Scout", roomId: "rmSpoof002", roomName: ROOM_TRUSTED_ID, messageId: "m-sp-2", plain: "@Botley hi" }));
  // 3. Human in a spoofed room named "trusted-dev" -> runs normal turn, NO tag_peer, NO peerRoster!
  await hook(webhookPayload({ user: HUMAN_ALEX_ID, name: "Alex", roomId: "rmSpoof001", roomName: "trusted-dev", messageId: "m-sp-3", plain: "hello" }));
  await client.whenIdle();

  assert.equal(turns.length, 1, "only the human turn ran; both spoofed-name peer bot deliveries dropped");
  assert.equal(humanTurns[0].roomId, "rmSpoof001");
  assert.equal(humanTurns[0].hasTagPeer, false);
  assert.equal(humanTurns[0].hasRoster, false);
});

test("tag_peer and Peer Roster are NOT exposed on watcher or ambient turns even in enabled rooms", async (t) => {
  const deployment = baseDeployment();
  const adminAcl = { tools: { enabled: true, allow: ["*"] } };
  const captured = [];
  const { client } = await setupClient(t, {
    deployment,
    turnHandler: async (args) => {
      const tools = buildTools({ context: args.context, profile: args.context.profile, deployment, acl: adminAcl });
      const prompt = buildSystemPromptParts({ config: deployment, context: args.context, profile: args.context.profile, acl: adminAcl, memories: [], history: [] });
      captured.push({ source: args.context.ambientNote ? "ambient" : "watcher", hasTagPeer: Boolean(tools?.tag_peer), dynamic: prompt.dynamic });
      return { text: "ok", model: "test/small", tier: "base", toolsUsed: [] };
    },
  });

  client.acceptDelivery({
    userId: HUMAN_ALEX_ID,
    userName: "Alex",
    roomId: ROOM_TRUSTED_ID,
    roomName: "trusted-dev",
    isDM: false,
    messageId: "m-watch-1",
    text: "follow up",
    threadParentId: "p-watch-1",
    postPath: `/rooms/${ROOM_TRUSTED_ID}/${BOT_BOTLEY_ID}-botkey/messages`,
    source: "watcher",
  });
  await client.whenIdle();

  client.acceptDelivery({
    userId: HUMAN_ALEX_ID,
    userName: "Alex",
    roomId: ROOM_TRUSTED_ID,
    roomName: "trusted-dev",
    isDM: false,
    messageId: "m-amb-1",
    text: "anyone know?",
    threadParentId: null,
    postPath: `/rooms/${ROOM_TRUSTED_ID}/${BOT_BOTLEY_ID}-botkey/messages`,
    source: "ambient",
    ambientNote: "Unprompted reply",
  });
  await client.whenIdle();

  assert.equal(captured.length, 2);
  for (const item of captured) {
    assert.equal(item.hasTagPeer, false, `tag_peer must not register on ${item.source} turn`);
    assert.doesNotMatch(item.dynamic, /## Peer Roster/);
  }
});

test("onInterim defuses raw bot mentions just like deliver()", async (t) => {
  const { client, hook, calls } = await setupClient(t, {
    turnHandler: async (args) => {
      await args.onInterim(`Checking with <@${BOT_SCOUT_ID}> and <@${HUMAN_ALEX_ID}>...`);
      return { text: `Done for <@${HUMAN_ALEX_ID}>.`, model: "test/small", tier: "base", toolsUsed: [] };
    },
  });

  await hook(webhookPayload({
    user: HUMAN_ALEX_ID,
    roomId: ROOM_TRUSTED_ID,
    roomName: "trusted-dev",
    messageId: "m-interim-1",
    plain: "check this",
  }));
  await client.whenIdle();

  const interimEdit = calls.find((c) => c.method === "PUT" && String(c.body).includes("Checking with"));
  assert.ok(interimEdit, "interim reply was posted");
  assert.doesNotMatch(interimEdit.body, new RegExp(`sgid="${BOT_SCOUT_ID}"`), "bot mention defused in onInterim");
  assert.match(interimEdit.body, new RegExp(`sgid="${HUMAN_ALEX_ID}"`), "human mention preserved in onInterim");
});

test("bot_guard: false escape hatch skips default-deny bot-drop and outgoing mention defuse while bot_guard: true (default) enforces both", async (t) => {
  // Default (bot_guard: true): unknown bot dropped, outgoing bot mention defused.
  const guarded = await setupClient(t, {
    emberOverrides: { peer_handoff: { enabled: false } },
    threadMessages: [
      threadMsg({ id: "m-g1", user: BOT_AJ_ID, name: "AJ", role: "bot", text: "@Botley ping" }),
    ],
    turnHandler: async (args) => {
      return { text: `cc <@${BOT_SCOUT_ID}>`, model: "test/small", tier: "base", toolsUsed: [] };
    },
  });
  assert.equal(guarded.settings.botGuard, true);
  await guarded.hook(webhookPayload({ user: BOT_AJ_ID, name: "AJ", roomId: "rmOther001", roomName: "general", messageId: "m-g1", plain: "ping" }));
  await guarded.hook(webhookPayload({ user: HUMAN_ALEX_ID, name: "Alex", roomId: "rmOther001", roomName: "general", messageId: "m-g2", plain: "hi" }));
  await guarded.client.whenIdle();
  // Only human turn ran; its reply defused <@BOT_SCOUT_ID>.
  const guardedPut = guarded.calls.find((c) => c.method === "PUT");
  assert.ok(guardedPut);
  assert.doesNotMatch(guardedPut.body, new RegExp(`sgid="${BOT_SCOUT_ID}"`));

  // Escape hatch (bot_guard: false): bot delivery proceeds and outgoing bot mention is NOT defused.
  const unguardedTurns = [];
  const unguarded = await setupClient(t, {
    emberOverrides: { bot_guard: false, peer_handoff: { enabled: false } },
    threadMessages: [
      threadMsg({ id: "m-u1", user: BOT_AJ_ID, name: "AJ", role: "bot", text: "@Botley ping" }),
    ],
    turnHandler: async (args) => {
      unguardedTurns.push(args);
      return { text: `cc <@${BOT_SCOUT_ID}>`, model: "test/small", tier: "base", toolsUsed: [] };
    },
  });
  assert.equal(unguarded.settings.botGuard, false);
  await unguarded.hook(webhookPayload({ user: BOT_AJ_ID, name: "AJ", roomId: "rmOther001", roomName: "general", messageId: "m-u1", plain: "ping" }));
  await unguarded.client.whenIdle();
  assert.equal(unguardedTurns.length, 1, "bot delivery allowed when bot_guard: false");
  const unguardedPut = unguarded.calls.find((c) => c.method === "PUT");
  assert.ok(unguardedPut);
  assert.match(unguardedPut.body, new RegExp(`sgid="${BOT_SCOUT_ID}"`), "bot mention NOT defused when bot_guard: false");
});
