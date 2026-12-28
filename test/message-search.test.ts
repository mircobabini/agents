// Shared message export (plugins/gateway/scripts/export-shared-messages.mjs)
// and the web searchMessages tool that reads it (lib/tools/messages.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type * as MessagesModule from "../lib/tools/messages";

const base = mkdtempSync(join(tmpdir(), "message-search-"));
process.env.DATA_DIR = join(base, "data");
mkdirSync(process.env.DATA_DIR);
const src = join(base, "messages.db");
const dest = join(base, "shared.db");
process.env.STRANGER_AGENTS_MESSAGE_SEARCH_DB = dest;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { exportMessages } = await import("../plugins/gateway/scripts/export-shared-messages.mjs" as string);
const { toFtsQuery, searchMessageDb, recentMessageDb, messageTools }: typeof MessagesModule =
  await import("../lib/tools/messages" + ".ts");

after(() => rmSync(base, { recursive: true, force: true }));

function seed() {
  const db = new Database(src);
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, workspace TEXT,
      channel_id TEXT, channel_name TEXT, thread_id TEXT, user_id TEXT NOT NULL,
      user_name TEXT, role TEXT NOT NULL, content TEXT NOT NULL,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, metadata TEXT, channel_type TEXT
    );
  `);
  const ins = db.prepare(`INSERT INTO messages (platform, workspace, channel_id, channel_name, channel_type, user_id, user_name, role, content)
    VALUES (?, ?, ?, ?, ?, 'U1', 'pat', ?, ?)`);
  const rows: [string, string, string, string, string | null, string, string][] = [
    ["slack", "acme", "C100", "general", "public", "user", "widget launch in general"],
    ["slack", "acme", "C100", "C100", null, "assistant", "widget reply with raw id name"],
    ["slack", "acme", "G200", "support", "private", "user", "widget question in support"],
    ["slack", "acme", "D300", "dm", "dm", "user", "widget secret in a dm"],
    ["slack", "acme", "C400", "mpdm-pat--sam-1", "public", "user", "widget in group dm"],
    ["slack", "acme", "C400", "C400", "private", "user", "widget group dm raw id"],
    ["slack", "acme", "C500", "leadership", "private", "user", "widget leadership plans"],
    ["slack", "acme", "C600", "board", "group", "user", "widget board plans"],
    ["slack", "acme", "C700", "C700", "public", "user", "widget never named"],
    ["slack", "acme", "C750", "unknown-type", null, "user", "widget without known channel type"],
    ["slack", "acme", "C800", "random", "im", "user", "widget typed as im"],
    ["slack", "otherco", "C100", "general", "public", "user", "widget other workspace"],
    ["discord", "acme", "C100", "general", "public", "user", "widget other platform"],
  ];
  for (const r of rows) ins.run(...r);
  db.close();
}

seed();
const result = exportMessages({
  src,
  dest,
  workspaces: ["slack:acme"],
  exclude: ["#leadership", "c600"],
});

test("export keeps only named shared public channels in allowed workspaces by default", () => {
  assert.deepEqual(result.channels, ["general"]);
  const rows = searchMessageDb(dest, { query: "widget", limit: 50 })!;
  assert.deepEqual(
    rows.map((r) => r.content).sort(),
    ["widget launch in general", "widget reply with raw id name"],
  );
  assert.ok(rows.every((r) => r.channel_name === "general"));
});

test("private channels stay excluded unless explicitly opted in, and DMs never opt in", () => {
  const optedInDest = join(base, "shared-opt-in.db");
  const optedIn = exportMessages({
    src,
    dest: optedInDest,
    workspaces: ["slack:acme"],
    exclude: ["#leadership", "c600"],
    includePrivate: ["support", "D300", "random", "mpdm-pat--sam-1", "leadership"],
  });
  assert.deepEqual(optedIn.channels, ["general", "support"]);
  const rows = searchMessageDb(optedInDest, { query: "widget", limit: 50 })!;
  assert.deepEqual(
    rows.map((r) => r.content).sort(),
    ["widget launch in general", "widget question in support", "widget reply with raw id name"],
  );
});

test("export file is world-readable for the web app user", () => {
  assert.equal(statSync(dest).mode & 0o777, 0o644);
});

test("export fails closed without an allowed workspace, for non-slack workspaces, or when src equals dest", () => {
  assert.throws(() => exportMessages({ src, dest, workspaces: [], exclude: [] }), /workspace/);
  assert.throws(() => exportMessages({ src, dest, workspaces: ["discord:acme"], exclude: [] }), /Only slack:/);
  assert.throws(() => exportMessages({ src, dest: src, workspaces: ["slack:acme"], exclude: [] }), /same file/);
});

test("FTS query quotes terms so punctuation can't break MATCH", () => {
  assert.equal(toFtsQuery('A/B "title"  testing'), '"A/B" "title" "testing"');
  assert.equal(toFtsQuery("   "), "");
  const rows = searchMessageDb(dest, { query: 'launch AND "general', limit: 5 });
  assert.ok(Array.isArray(rows));
});

test("recent messages read from the shared DB", () => {
  const rows = recentMessageDb(dest, { hours: 24, limit: 50 })!;
  assert.equal(rows.length, 2);
});

test("tools are registered when the DB is configured and search through it", async () => {
  const search = (messageTools as Record<string, { execute: (i: unknown) => Promise<{ results: string }> }>).searchMessages;
  const out = await search.execute({ query: "secret", platform: "all", limit: 10 });
  assert.equal(out.results, "No messages found.");
  const hit = await search.execute({ query: "launch", platform: "slack", limit: 10 });
  assert.match(hit.results, /slack\/#general/);
});

test("missing DB or unindexed DB reads as unavailable, not a crash", () => {
  assert.equal(searchMessageDb(join(base, "nope.db"), { query: "x", limit: 1 }), null);
  // Raw gateway source DB lacks messages_fts; should return null cleanly rather than throwing.
  assert.equal(searchMessageDb(src, { query: "widget", limit: 1 }), null);
});
