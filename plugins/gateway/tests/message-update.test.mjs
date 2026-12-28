import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { storeMessage, updateMessageContent } from "../src/history/store.js";

function tempDbPath() {
  return join(mkdtempSync(join(tmpdir(), "gateway-msgupd-")), "messages.db");
}

function readContent(dbPath, platform, platformMessageId) {
  const db = new Database(dbPath);
  const row = db.prepare("SELECT content FROM messages WHERE platform = ? AND platform_message_id = ?").get(platform, platformMessageId);
  db.close();
  return row?.content;
}

test("updateMessageContent rewrites a stored message by platform message id", () => {
  const dbPath = tempDbPath();
  storeMessage({
    dbPath, sessionId: null, platform: "discord", workspace: "g1",
    channelId: "C1", channelName: "general", threadId: "T1",
    userId: "BOT", userName: "PeerBot", role: "assistant",
    content: "Thinking…", platformMessageId: "msg-1", channelType: "public",
  });
  assert.equal(readContent(dbPath, "discord", "msg-1"), "Thinking…");

  const changed = updateMessageContent({ dbPath, platform: "discord", platformMessageId: "msg-1", content: "Here is the real answer." });
  assert.equal(changed, true);
  assert.equal(readContent(dbPath, "discord", "msg-1"), "Here is the real answer.");
});

test("updateMessageContent is a no-op for an unknown message id", () => {
  const dbPath = tempDbPath();
  const changed = updateMessageContent({ dbPath, platform: "discord", platformMessageId: "nope", content: "x" });
  assert.equal(changed, false);
});

test("updateMessageContent ignores missing args", () => {
  const dbPath = tempDbPath();
  assert.equal(updateMessageContent({ dbPath, platform: "discord", platformMessageId: null, content: "x" }), false);
  assert.equal(updateMessageContent({ dbPath, platform: "discord", platformMessageId: "m", content: null }), false);
});
