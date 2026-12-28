import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  clearStickyModelTier,
  getConversationSessionMetadata,
  getStickyModelTier,
  getOrCreateConversationSession,
  promoteStickyModelTier,
  storeMessage,
  trackSessionActivity,
  updateConversationSessionMetadata,
} from "../src/history/store.js";

function tempDbPath() {
  return join(mkdtempSync(join(tmpdir(), "gateway-session-")), "messages.db");
}

test("conversation sessions are keyed by Slack workspace/channel/thread", () => {
  const dbPath = tempDbPath();
  const base = {
    dbPath,
    platform: "slack",
    workspace: "acme",
    channelId: "C123",
    channelName: "general",
    threadId: "1770000000.000100",
    userId: "U123",
    userName: "Alex",
  };

  const first = getOrCreateConversationSession(base);
  const same = getOrCreateConversationSession({ ...base, userId: "U456", userName: "Pat" });
  const otherThread = getOrCreateConversationSession({ ...base, threadId: "1770000000.000200" });

  assert.equal(same.id, first.id);
  assert.notEqual(otherThread.id, first.id);
  assert.equal(first.conversation_key, "slack:acme:C123:1770000000.000100");
});

test("stored messages can be associated with a conversation session", () => {
  const dbPath = tempDbPath();
  const session = getOrCreateConversationSession({
    dbPath,
    platform: "slack",
    workspace: "acme",
    channelId: "C123",
    threadId: "1770000000.000100",
    userId: "U123",
    userName: "Alex",
  });

  storeMessage({
    dbPath,
    sessionId: session.id,
    platform: "slack",
    workspace: "acme",
    channelId: "C123",
    threadId: "1770000000.000100",
    userId: "U123",
    userName: "Alex",
    role: "user",
    content: "Follow up in the same thread",
    platformMessageId: "1770000001.000100",
    channelType: "public",
  });
  trackSessionActivity({ dbPath, sessionId: session.id, increment: 1 });

  const db = new Database(dbPath, { readonly: true });
  const row = db.prepare("SELECT session_id, content FROM messages").get();
  const updated = db.prepare("SELECT message_count FROM conversation_sessions WHERE id = ?").get(session.id);
  db.close();

  assert.equal(row.session_id, session.id);
  assert.equal(row.content, "Follow up in the same thread");
  assert.equal(updated.message_count, 1);
});

test("structured context checkpoints persist in session metadata", () => {
  const dbPath = tempDbPath();
  const session = getOrCreateConversationSession({
    dbPath,
    platform: "discord",
    workspace: "test-workspace",
    channelId: "D123",
    threadId: "T123",
    userId: "U123",
    userName: "Test User",
  });
  const checkpoint = {
    summary: "Goal\nDraft ticket #2773 email\n\nDecisions\nDo not hydrate images",
    version: 2,
    throughTs: "1770000001.000100",
    trigger: "preflight",
  };

  updateConversationSessionMetadata({
    dbPath,
    sessionId: session.id,
    patch: { context_checkpoint: checkpoint },
  });

  assert.deepEqual(
    getConversationSessionMetadata({ dbPath, sessionId: session.id }).context_checkpoint,
    checkpoint,
  );
});

test("sticky model tier promotion is monotonic in session metadata", () => {
  const dbPath = tempDbPath();
  const session = getOrCreateConversationSession({
    dbPath,
    platform: "slack",
    workspace: "acme",
    channelId: "C123",
    threadId: "1770000000.000100",
    userId: "U123",
    userName: "Alex",
    metadata: { source: "test" },
  });

  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id }), null);
  assert.equal(promoteStickyModelTier({ dbPath, sessionId: session.id, tier: "mid", reason: "writing" }), "mid");
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id }), "mid");
  assert.equal(promoteStickyModelTier({ dbPath, sessionId: session.id, tier: "base", reason: "default" }), "mid");
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id }), "mid");
  assert.equal(promoteStickyModelTier({ dbPath, sessionId: session.id, tier: "top", reason: "image-attached" }), "top");
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id }), "top");

  const db = new Database(dbPath, { readonly: true });
  const row = db.prepare("SELECT metadata FROM conversation_sessions WHERE id = ?").get(session.id);
  db.close();
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.source, "test");
  assert.equal(metadata.model_tier_floor, "top");
  assert.equal(metadata.model_tier_floor_reason, "image-attached");
});

test("sticky model tier floor expires after the TTL", () => {
  const dbPath = tempDbPath();
  const session = getOrCreateConversationSession({
    dbPath,
    platform: "discord",
    workspace: "dm",
    channelId: "D123",
    userId: "U123",
    userName: "Alex",
    isDM: true,
  });

  promoteStickyModelTier({ dbPath, sessionId: session.id, tier: "top", reason: "complex" });
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id }), "top");

  // Backdate the floor past the TTL — a weeks-old DM escalation must not stick.
  const staleTs = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  updateConversationSessionMetadata({
    dbPath,
    sessionId: session.id,
    patch: { model_tier_floor_updated_at: staleTs },
  });
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id }), null);
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id, ttlMs: null }), "top");

  // A new promotion replaces an expired higher floor instead of no-oping.
  assert.equal(promoteStickyModelTier({ dbPath, sessionId: session.id, tier: "mid", reason: "writing" }), "mid");
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id }), "mid");
});

test("equal-tier promotion refreshes the floor timestamp", () => {
  const dbPath = tempDbPath();
  const session = getOrCreateConversationSession({
    dbPath,
    platform: "slack",
    workspace: "acme",
    channelId: "C123",
    threadId: "1770000000.000100",
    userId: "U123",
    userName: "Alex",
  });

  promoteStickyModelTier({ dbPath, sessionId: session.id, tier: "top", reason: "complex" });
  const first = getConversationSessionMetadata({ dbPath, sessionId: session.id }).model_tier_floor_updated_at;
  const nearExpiryTs = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  updateConversationSessionMetadata({
    dbPath,
    sessionId: session.id,
    patch: { model_tier_floor_updated_at: nearExpiryTs },
  });
  promoteStickyModelTier({ dbPath, sessionId: session.id, tier: "top", reason: "still complex" });
  const refreshed = getConversationSessionMetadata({ dbPath, sessionId: session.id });
  assert.ok(Date.parse(refreshed.model_tier_floor_updated_at) >= Date.parse(first));
  assert.equal(refreshed.model_tier_floor_reason, "still complex");
});

test("clearStickyModelTier removes the floor", () => {
  const dbPath = tempDbPath();
  const session = getOrCreateConversationSession({
    dbPath,
    platform: "discord",
    workspace: "dm",
    channelId: "D123",
    userId: "U123",
    userName: "Alex",
    isDM: true,
  });

  promoteStickyModelTier({ dbPath, sessionId: session.id, tier: "top", reason: "complex" });
  clearStickyModelTier({ dbPath, sessionId: session.id });
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id }), null);
  assert.equal(getStickyModelTier({ dbPath, sessionId: session.id, ttlMs: null }), null);
});

test("initializes against a legacy messages table created before session_id existed", () => {
  const dbPath = tempDbPath();

  // Simulate a database from an older gateway build: a messages table with no
  // session_id column. initDb's schema block creates an index on
  // messages(session_id), which throws "no such column: session_id" unless the
  // column is added first. This reproduces the production restart break.
  const legacy = new Database(dbPath);
  legacy.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      workspace TEXT,
      channel_id TEXT,
      channel_name TEXT,
      thread_id TEXT,
      user_id TEXT NOT NULL,
      user_name TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      metadata TEXT,
      platform_message_id TEXT,
      channel_type TEXT
    );
  `);
  legacy
    .prepare(`INSERT INTO messages (platform, user_id, role, content) VALUES ('slack', 'U1', 'user', 'legacy row')`)
    .run();
  legacy.close();

  // Must not throw, and the session-creation path must work end to end.
  const session = getOrCreateConversationSession({
    dbPath,
    platform: "slack",
    workspace: "acme-chat",
    channelId: "C999",
    threadId: "1770000000.000900",
    userId: "U1",
    userName: "Alex",
  });
  assert.ok(session.id);

  // The column was backfilled and the pre-existing row preserved.
  const db = new Database(dbPath, { readonly: true });
  const columns = db.prepare(`PRAGMA table_info(messages)`).all().map((row) => row.name);
  const count = db.prepare(`SELECT COUNT(*) AS n FROM messages`).get().n;
  db.close();
  assert.ok(columns.includes("session_id"));
  assert.equal(count, 1);
});
