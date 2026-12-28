import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { storeMessage } from "../src/history/store.js";

function tempDbPath() {
  return join(mkdtempSync(join(tmpdir(), "gateway-store-cap-")), "messages.db");
}

function baseArgs(dbPath, overrides = {}) {
  return {
    dbPath,
    platform: "slack",
    workspace: "test-workspace",
    channelId: "C123",
    channelName: "general",
    threadId: "1770000000.000100",
    userId: "U123",
    userName: "Alex",
    role: "assistant",
    ...overrides,
  };
}

test("storeMessage caps an oversized message before writing it to disk", () => {
  const dbPath = tempDbPath();
  const huge = "x".repeat(50000);
  storeMessage(baseArgs(dbPath, { content: huge }));
  const row = new Database(dbPath, { readonly: true }).prepare("SELECT content FROM messages LIMIT 1").get();
  assert.ok(row.content.length < huge.length, "stored content must be shorter than the raw oversized input");
  assert.match(row.content, /truncated, was 50000 chars/);
});
