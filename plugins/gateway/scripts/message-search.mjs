#!/usr/bin/env node
import Database from "better-sqlite3";
import { existsSync } from "fs";
import { loadEnv } from "../src/env.js";

loadEnv();

const DB_PATH = process.env.MESSAGES_DB_PATH || process.env.STRANGER_AGENTS_GATEWAY_MESSAGES_DB || "data/messages.db";

if (!existsSync(DB_PATH)) {
  console.error(`Database not found: ${DB_PATH}`);
  process.exit(1);
}

const db = new Database(DB_PATH, { readonly: true });

function formatMessage(row) {
  const meta = row.metadata ? JSON.parse(row.metadata) : {};
  const model = meta.model ? ` [${meta.model}]` : "";
  return `[${row.timestamp}] ${row.platform}/${row.channel_name || "dm"}${row.thread_id ? ` (thread:${row.thread_id})` : ""} ${row.user_name}${model}: ${row.content}`;
}

function parseArgs(args) {
  const opts = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--platform" && args[i + 1]) opts.platform = args[++i];
    else if (args[i] === "--workspace" && args[i + 1]) opts.workspace = args[++i];
    else if (args[i] === "--user" && args[i + 1]) opts.userName = args[++i];
    else if (args[i] === "--channel" && args[i + 1]) opts.channelName = args[++i];
    else if (args[i] === "--thread" && args[i + 1]) opts.threadId = args[++i];
    else if (args[i] === "--hours" && args[i + 1]) opts.hoursBack = parseInt(args[++i], 10);
    else if (args[i] === "--limit" && args[i + 1]) opts.limit = parseInt(args[++i], 10);
    else if (args[i] === "--json") opts.json = true;
  }
  return opts;
}

function search(query, opts = {}) {
  const { platform, workspace, userName, channelName, threadId, hoursBack, limit = 20 } = opts;
  try {
    let sql = `
      SELECT m.*
      FROM messages m
      JOIN messages_fts fts ON m.id = fts.rowid
      WHERE messages_fts MATCH ?
    `;
    const params = [query.replace(/"/g, "\"\"")];
    if (platform) { sql += " AND m.platform = ?"; params.push(platform); }
    if (workspace) { sql += " AND m.workspace = ?"; params.push(workspace); }
    if (userName) { sql += " AND m.user_name LIKE ?"; params.push(`%${userName}%`); }
    if (channelName) { sql += " AND m.channel_name LIKE ?"; params.push(`%${channelName}%`); }
    if (threadId) { sql += " AND m.thread_id = ?"; params.push(threadId); }
    if (hoursBack) { sql += " AND m.timestamp > datetime('now', ?)"; params.push(`-${hoursBack} hours`); }
    sql += " ORDER BY m.timestamp DESC LIMIT ?";
    params.push(limit);
    return db.prepare(sql).all(...params);
  } catch {
    let sql = "SELECT * FROM messages WHERE content LIKE ?";
    const params = [`%${query}%`];
    if (platform) { sql += " AND platform = ?"; params.push(platform); }
    if (workspace) { sql += " AND workspace = ?"; params.push(workspace); }
    if (userName) { sql += " AND user_name LIKE ?"; params.push(`%${userName}%`); }
    if (channelName) { sql += " AND channel_name LIKE ?"; params.push(`%${channelName}%`); }
    if (threadId) { sql += " AND thread_id = ?"; params.push(threadId); }
    if (hoursBack) { sql += " AND timestamp > datetime('now', ?)"; params.push(`-${hoursBack} hours`); }
    sql += " ORDER BY timestamp DESC LIMIT ?";
    params.push(limit);
    return db.prepare(sql).all(...params);
  }
}

function getThread(threadId, limit = 100, opts = {}) {
  const { platform, workspace } = opts;
  let sql = "SELECT * FROM messages WHERE thread_id = ?";
  const params = [threadId];
  if (platform) { sql += " AND platform = ?"; params.push(platform); }
  if (workspace) { sql += " AND workspace = ?"; params.push(workspace); }
  sql += " ORDER BY timestamp ASC LIMIT ?";
  params.push(limit);
  return db.prepare(sql).all(...params);
}

function getRecent(opts = {}) {
  const { limit = 20, hoursBack = 24, platform, workspace } = opts;
  let sql = "SELECT * FROM messages WHERE timestamp > datetime('now', ?)";
  const params = [`-${hoursBack} hours`];
  if (platform) { sql += " AND platform = ?"; params.push(platform); }
  if (workspace) { sql += " AND workspace = ?"; params.push(workspace); }
  sql += " ORDER BY timestamp DESC LIMIT ?";
  params.push(limit);
  return db.prepare(sql).all(...params);
}

function stats() {
  const total = db.prepare("SELECT COUNT(*) as c FROM messages").get().c;
  const platforms = db.prepare("SELECT platform, COUNT(*) as c FROM messages GROUP BY platform").all();
  const recent = db.prepare("SELECT MIN(timestamp) as oldest, MAX(timestamp) as newest FROM messages").get();
  return { total, platforms, timeRange: recent };
}

const [, , command, ...rest] = process.argv;
if (!command) {
  console.log(`Usage:
  message-search search <query> [--platform slack] [--workspace acme] [--user name] [--channel name] [--hours N] [--limit N] [--json]
  message-search thread <thread_id> [--platform slack] [--workspace acme] [--limit N] [--json]
  message-search recent [--hours 24] [--platform slack] [--workspace acme] [--limit N] [--json]
  message-search stats`);
  process.exit(0);
}

const opts = parseArgs(rest);
let results;

switch (command) {
  case "search":
    results = search(rest[0], opts);
    break;
  case "thread":
    results = getThread(rest[0], opts.limit || 100, opts);
    break;
  case "recent":
    results = getRecent(opts);
    break;
  case "stats": {
    const s = stats();
    console.log(`Total messages: ${s.total}`);
    console.log(`Time range: ${s.timeRange.oldest} -> ${s.timeRange.newest}`);
    console.log("\nBy platform:");
    s.platforms.forEach((p) => console.log(`  ${p.platform}: ${p.c}`));
    process.exit(0);
  }
  default:
    results = search(command, opts);
}

if (opts.json) {
  console.log(JSON.stringify(results, null, 2));
} else if (!results.length) {
  console.log("No messages found.");
} else {
  const display = command === "thread" ? results : results.reverse();
  display.forEach((row) => console.log(formatMessage(row)));
  console.log(`\n${results.length} message(s) found.`);
}

db.close();
