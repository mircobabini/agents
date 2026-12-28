#!/usr/bin/env node
/**
 * mint-api-key.mjs — generate a new Stranger Agents API key without going through
 * the UI. Useful for first-time cron setup on a fresh deployment.
 *
 * Writes a SHA-256 hash of the key into the `api_keys` table; prints the
 * raw key to stdout ONCE. The raw key is not recoverable later — save it
 * to your env file immediately.
 *
 * Usage:
 *   node scripts/mint-api-key.mjs --email <user@example.com> --name "feeds-cron"
 *
 * Options:
 *   --email <addr>   Email of the user the key belongs to. Required if
 *                    the DB has more than one user.
 *   --name <label>   Human-readable label for the key. Default: "cli-minted".
 *   --user-id <id>   Bind to a specific user id (skips email lookup).
 *   --scopes <csv>   Comma-separated scopes. Default: "admin" (a legacy label
 *                    with full access). Enforced scopes restrict the key to
 *                    matching routes: "jobs:worker" for agents-worker,
 *                    "jobs" for job-only clients (see lib/api-scopes.ts).
 *   --db <path>      Path to the SQLite DB. Defaults to STRANGER_AGENTS_DB_PATH
 *                    or ./data/agents.db.
 *
 * Exits 0 on success, 1 on error (no user found, ambiguous email, etc.).
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";

const args = process.argv.slice(2);
function flag(name, def = null) {
  const eqIdx = args.findIndex((a) => a.startsWith(`--${name}=`));
  if (eqIdx >= 0) return args[eqIdx].slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith("--")) return args[i + 1];
  if (args.includes(`--${name}`)) return true;
  return def;
}

const email = flag("email");
const userIdFlag = flag("user-id");
const name = flag("name", "cli-minted");
const scopesArg = flag("scopes", "admin");
const dbPath = resolve(
  flag("db") || process.env.STRANGER_AGENTS_DB_PATH || "data/agents.db",
);

if (!existsSync(dbPath)) {
  console.error(`[mint-api-key] DB not found at ${dbPath}`);
  console.error(`Set --db, or STRANGER_AGENTS_DB_PATH, or run from the repo root.`);
  process.exit(1);
}

let db;
try {
  db = new Database(dbPath, { readonly: false });
} catch (e) {
  console.error(`[mint-api-key] Failed to open ${dbPath}: ${e.message}`);
  process.exit(1);
}

// Resolve target user.
let userRow;
if (userIdFlag) {
  userRow = db.prepare("SELECT id, email, role FROM users WHERE id = ?").get(
    parseInt(userIdFlag, 10),
  );
  if (!userRow) {
    console.error(`[mint-api-key] No user with id=${userIdFlag}`);
    process.exit(1);
  }
} else if (email) {
  userRow = db.prepare("SELECT id, email, role FROM users WHERE email = ?").get(
    email,
  );
  if (!userRow) {
    console.error(`[mint-api-key] No user with email=${email}`);
    process.exit(1);
  }
} else {
  const users = db.prepare("SELECT id, email, role FROM users").all();
  if (users.length === 0) {
    console.error(
      `[mint-api-key] No users in DB. Sign in to the UI once first to create your user row.`,
    );
    process.exit(1);
  }
  if (users.length > 1) {
    console.error(`[mint-api-key] Multiple users; pick one with --email or --user-id:`);
    for (const u of users) console.error(`  ${u.id}  ${u.email}  (${u.role})`);
    process.exit(1);
  }
  userRow = users[0];
}

const scopes = scopesArg.split(",").map((s) => s.trim()).filter(Boolean);

// Generate, hash, insert.
const rawKey = "fg_" + randomBytes(32).toString("hex");
const keyHash = createHash("sha256").update(rawKey).digest("hex");
const keyPrefix = rawKey.slice(0, 10);
const id = "apikey_" + randomBytes(8).toString("hex");

db.prepare(
  `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, scopes, created_at)
   VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
).run(id, userRow.id, name, keyHash, keyPrefix, JSON.stringify(scopes));

console.log("");
console.log(`Key minted: id=${id} prefix=${keyPrefix} user=${userRow.email} scopes=${scopes.join(",")}`);
console.log("");
console.log("Raw key (save this — it is not recoverable later):");
console.log("");
console.log(`  ${rawKey}`);
console.log("");
console.log(`Put it in your env file as:`);
console.log("");
console.log(`  STRANGER_AGENTS_API_KEY=${rawKey}`);
console.log("");
