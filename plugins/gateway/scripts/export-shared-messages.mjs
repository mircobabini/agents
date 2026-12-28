#!/usr/bin/env node
// Builds a filtered, read-only copy of the gateway message history for the
// web app's searchMessages tool. Only rows from allowed workspaces and shared
// public channels are copied by default; private/group channels require
// --include-private-channel, and DMs, group DMs, and excluded channels never
// leave the source DB. Policy is fail-closed: a channel must be positively
// identified by a real name before any of its rows are exported.
import Database from "better-sqlite3";
import { chmodSync, existsSync, realpathSync, renameSync, rmSync } from "fs";
import { pathToFileURL } from "url";

const DM_TYPES = new Set(["dm", "im", "mpim", "group_dm"]);
const PRIVATE_TYPES = new Set(["private", "group"]);

export function parseArgs(argv) {
  const opts = { workspaces: [], exclude: [], includePrivate: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--src" && next) { opts.src = next; i += 1; }
    else if (arg === "--dest" && next) { opts.dest = next; i += 1; }
    else if (arg === "--workspace" && next) { opts.workspaces.push(next); i += 1; }
    else if (arg === "--exclude-channel" && next) { opts.exclude.push(next); i += 1; }
    else if (arg === "--include-private-channel" && next) { opts.includePrivate.push(next); i += 1; }
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  return opts;
}

function isDmName(name) {
  return /^mpdm-/i.test(name || "");
}

// Slack conversation IDs: C = public channel, G = private channel/group, D = DM.
function isValidChannelId(platform, channelId) {
  if (!channelId) return false;
  if (platform === "slack") return /^[CG][A-Z0-9]+$/.test(channelId);
  return true;
}

function isPrivateChannelId(platform, channelId) {
  return platform === "slack" && /^G[A-Z0-9]+$/.test(channelId || "");
}

/**
 * Decide which channels may be exported.
 * Returns Map<"platform|workspace|channel_id", resolvedName>.
 */
export function eligibleChannels(srcDb, { workspaces, exclude = [], includePrivate = [] }) {
  const allowed = new Set(workspaces);
  const normalizeList = (items) => new Set(items.map((e) => String(e).trim().replace(/^#/, "").toLowerCase()).filter(Boolean));
  const excluded = normalizeList(exclude);
  const includedPrivate = normalizeList(includePrivate);
  const rows = srcDb.prepare(`
    SELECT DISTINCT platform, workspace, channel_id, channel_name, channel_type
    FROM messages
  `).all();

  const channels = new Map();
  for (const row of rows) {
    const key = `${row.platform}|${row.workspace}|${row.channel_id}`;
    let ch = channels.get(key);
    if (!ch) {
      ch = {
        platform: row.platform,
        workspace: row.workspace,
        channelId: row.channel_id,
        names: new Set(),
        blocked: false,
        hasPublic: false,
        isPrivate: isPrivateChannelId(row.platform, row.channel_id),
      };
      channels.set(key, ch);
    }
    const type = String(row.channel_type || "").toLowerCase();
    if (DM_TYPES.has(type)) ch.blocked = true;
    if (PRIVATE_TYPES.has(type)) ch.isPrivate = true;
    if (type === "public") ch.hasPublic = true;
    const name = (row.channel_name || "").trim();
    if (isDmName(name)) ch.blocked = true;
    if (name && name !== row.channel_id) ch.names.add(name.replace(/^#/, ""));
  }

  const eligible = new Map();
  for (const [key, ch] of channels) {
    if (ch.blocked) continue;
    if (ch.platform !== "slack") continue;
    if (!allowed.has(`${ch.platform}:${ch.workspace}`)) continue;
    if (!isValidChannelId(ch.platform, ch.channelId)) continue;
    if (ch.names.size === 0) continue;
    const idLower = String(ch.channelId).toLowerCase();
    if (excluded.has(idLower)) continue;
    if ([...ch.names].some((n) => excluded.has(n.toLowerCase()))) continue;
    if (ch.isPrivate) {
      const explicitlyIncluded = includedPrivate.has(idLower) || [...ch.names].some((n) => includedPrivate.has(n.toLowerCase()));
      if (!explicitlyIncluded) continue;
    } else if (!ch.hasPublic) {
      continue;
    }
    eligible.set(key, [...ch.names].sort()[0]);
  }
  return eligible;
}

export function exportMessages({ src, dest, workspaces, exclude = [], includePrivate = [] }) {
  if (!src || !dest) throw new Error("--src and --dest are required");
  if (!workspaces.length) throw new Error("At least one --workspace slack:<workspace> is required");
  for (const ws of workspaces) {
    if (!String(ws).startsWith("slack:")) {
      throw new Error(`Only slack:<workspace> is supported (got ${ws})`);
    }
  }
  if (!existsSync(src)) throw new Error(`Source DB not found: ${src}`);
  if (existsSync(dest) && realpathSync(src) === realpathSync(dest)) {
    throw new Error("--src and --dest must not resolve to the same file");
  }

  const tmp = `${dest}.tmp-${process.pid}`;
  let srcDb = null;
  let out = null;
  let renamed = false;
  try {
    srcDb = new Database(src, { readonly: true, fileMustExist: true });
    const eligible = eligibleChannels(srcDb, { workspaces, exclude, includePrivate });

    rmSync(tmp, { force: true });
    out = new Database(tmp);
    out.pragma("journal_mode = DELETE");
    out.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY,
        platform TEXT NOT NULL,
        workspace TEXT,
        channel_id TEXT,
        channel_name TEXT,
        thread_id TEXT,
        user_name TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp DATETIME
      );
      CREATE INDEX idx_messages_recent ON messages(timestamp DESC);
      CREATE INDEX idx_messages_thread ON messages(thread_id, timestamp);
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        content, user_name, channel_name,
        content='messages', content_rowid='id'
      );
    `);

    const insert = out.prepare(`
      INSERT INTO messages (id, platform, workspace, channel_id, channel_name, thread_id, user_name, role, content, timestamp)
      VALUES (@id, @platform, @workspace, @channel_id, @channel_name, @thread_id, @user_name, @role, @content, @timestamp)
    `);
    const select = srcDb.prepare(`
      SELECT id, platform, workspace, channel_id, thread_id, user_name, role, content, timestamp
      FROM messages
      WHERE role IN ('user', 'assistant')
      ORDER BY id
    `);

    let count = 0;
    out.transaction(() => {
      for (const row of select.iterate()) {
        const name = eligible.get(`${row.platform}|${row.workspace}|${row.channel_id}`);
        if (!name) continue;
        insert.run({ ...row, channel_name: name });
        count += 1;
      }
    })();
    out.exec("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')");
    out.close();
    out = null;
    srcDb.close();
    srcDb = null;

    chmodSync(tmp, 0o644);
    renameSync(tmp, dest);
    renamed = true;
    return { rows: count, channels: [...new Set(eligible.values())].sort() };
  } finally {
    try { out?.close(); } catch { /* ignore */ }
    try { srcDb?.close(); } catch { /* ignore */ }
    if (!renamed) rmSync(tmp, { force: true });
  }
}

const USAGE = `Usage: export-shared-messages.mjs --src <messages.db> --dest <shared.db> \\
  --workspace <slack:workspace> [--workspace ...] [--exclude-channel <name|id> ...] [--include-private-channel <name|id> ...]

Example:
  export-shared-messages.mjs --src ~/data/messages.db --dest ~/data/shared-messages.db \\
    --workspace slack:acme --exclude-channel leadership --exclude-channel C0123456789`;

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(USAGE);
      process.exit(0);
    }
    const { rows, channels } = exportMessages(opts);
    console.log(`Exported ${rows} messages from ${channels.length} channels: ${channels.join(", ")}`);
  } catch (err) {
    console.error(err.message);
    console.error(USAGE);
    process.exit(1);
  }
}
