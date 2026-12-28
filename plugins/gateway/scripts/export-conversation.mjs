#!/usr/bin/env node
/**
 * Export one conversation_session (or thread key) from a messages DB as a
 * portable JSONL envelope on stdout.
 *
 * Generic: no host branding. Reads messages.metadata.toolTrace when present.
 *
 * Usage:
 *   node scripts/export-conversation.mjs --db /path/to/messages.db --session sess_xxx
 *   node scripts/export-conversation.mjs --db ... --platform slack --workspace W --channel C --thread T
 *
 * Envelope lines:
 *   { "type": "session_meta", ... }
 *   { "type": "message", "role", "content", "toolsUsed"?, ... }
 *   { "type": "tool_event", "phase", "name", "input"?, "output"?, ... }
 */
import Database from "better-sqlite3";

function parseArgs(argv) {
  const out = { db: process.env.MESSAGES_DB_PATH || null, session: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") out.db = argv[++i];
    else if (a === "--session") out.session = argv[++i];
    else if (a === "--platform") out.platform = argv[++i];
    else if (a === "--workspace") out.workspace = argv[++i];
    else if (a === "--channel") out.channel = argv[++i];
    else if (a === "--thread") out.thread = argv[++i];
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

function usage() {
  console.error(`Usage:
  export-conversation --db PATH --session ID
  export-conversation --db PATH --platform slack --workspace WS --channel CH --thread TS`);
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.db) {
  usage();
  process.exit(args.help ? 0 : 1);
}

const db = new Database(args.db, { readonly: true });

let session;
if (args.session) {
  session = db.prepare(`SELECT * FROM conversation_sessions WHERE id = ?`).get(args.session);
} else if (args.platform && args.channel) {
  const key = [args.platform, args.workspace || "", args.channel, args.thread || ""]
    .join(":")
    .replace(/::+/g, ":");
  // Prefer exact conversation_key match when possible
  session = db
    .prepare(
      `SELECT * FROM conversation_sessions
       WHERE platform = ? AND ifnull(workspace,'') = ifnull(?, '')
         AND channel_id = ? AND ifnull(thread_id,'') = ifnull(?, '')
       LIMIT 1`,
    )
    .get(args.platform, args.workspace || null, args.channel, args.thread || null);
  if (!session) {
    // Fall through to ad-hoc export with synthetic id
    session = {
      id: key || `export:${Date.now()}`,
      conversation_key: key,
      platform: args.platform,
      workspace: args.workspace || null,
      channel_id: args.channel,
      thread_id: args.thread || null,
      created_at: null,
      last_activity_at: null,
      message_count: 0,
      is_dm: 0,
      status: "export",
    };
  }
} else {
  usage();
  process.exit(1);
}

if (!session) {
  console.error("Session not found");
  process.exit(1);
}

let messages = db
  .prepare(
    `SELECT role, content, user_name, timestamp, metadata, platform_message_id
     FROM messages WHERE session_id = ? ORDER BY id ASC`,
  )
  .all(session.id);

if (!messages.length) {
  messages = db
    .prepare(
      `SELECT role, content, user_name, timestamp, metadata, platform_message_id
       FROM messages
       WHERE platform = ? AND ifnull(workspace,'') = ifnull(?, '')
         AND channel_id = ? AND ifnull(thread_id,'') = ifnull(?, '')
       ORDER BY id ASC`,
    )
    .all(session.platform, session.workspace, session.channel_id, session.thread_id);
}

function parseMeta(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

console.log(
  JSON.stringify({
    type: "session_meta",
    timestamp: session.created_at,
    payload: {
      id: session.id,
      conversation_key: session.conversation_key,
      platform: session.platform,
      workspace: session.workspace,
      channel_id: session.channel_id,
      channel_name: session.channel_name,
      thread_id: session.thread_id,
      user_id: session.user_id,
      user_name: session.user_name,
      is_dm: session.is_dm,
      status: session.status,
      created_at: session.created_at,
      last_activity_at: session.last_activity_at,
      message_count: session.message_count,
      source: "export-conversation",
    },
  }),
);

for (const m of messages) {
  const meta = parseMeta(m.metadata);
  console.log(
    JSON.stringify({
      type: "message",
      timestamp: m.timestamp,
      role: m.role,
      user_name: m.user_name,
      content: m.content,
      platform_message_id: m.platform_message_id,
      toolsUsed: meta?.toolsUsed,
      model: meta?.model,
      tier: meta?.tier,
    }),
  );
  const trace = Array.isArray(meta?.toolTrace) ? meta.toolTrace : [];
  for (const ev of trace) {
    const line = {
      type: "tool_event",
      timestamp: m.timestamp,
      step: ev.step,
      phase: ev.phase,
      name: ev.name,
      toolCallId: ev.toolCallId || null,
      isError: ev.isError || false,
      input: ev.input,
      output: ev.output,
    };
    // Preserve omit/meta diagnostics from buildToolTrace
    if (ev.reason != null) line.reason = ev.reason;
    if (ev.tools != null) line.tools = ev.tools;
    if (ev.durationMs != null) line.durationMs = ev.durationMs;
    if (ev.cacheHit != null) line.cacheHit = ev.cacheHit;
    console.log(JSON.stringify(line));
  }
}

db.close();
