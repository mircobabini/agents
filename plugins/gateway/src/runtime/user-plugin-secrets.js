import { createDecipheriv, createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

// Read-only bridge to the per-user plugin secrets the web app stores
// (lib/secrets.ts, table user_plugin_secrets, AES-256-GCM). Deployment tool
// plugins receive getRequesterPluginSecret (bound to the turn's verified
// identity) and getUserPluginSecretByEmail through their factory `api`, so a
// tool can act with the chat user's own credential instead of a shared one.
//
// Identity contract: whoever supplies the email decides whose credential is
// decrypted. It must come from the turn's verified identity (context.userEmail
// as resolved by the platform adapter, or a registry lookup keyed by the
// platform user id), never from chat text or model-filled tool arguments.
// Prefer getRequesterPluginSecret, which enforces that.
//
// The gateway process needs:
//   STRANGER_AGENTS_SECRET_KEY     same value the web app uses
//   STRANGER_AGENTS_WEB_DB_PATH    path to the web app's agents.db, or
//   STRANGER_AGENTS_WEB_DATA_DIR   the web app's DATA_DIR (agents.db inside)
// With neither path set it falls back to $DATA_DIR/agents.db, matching the
// web app when both processes share one data dir. A missing database means
// "no secret" rather than an error, so deployments without the web app work.

const KEY_VERSION = 1;

let cached = null;

function webDbPath() {
  if (process.env.STRANGER_AGENTS_WEB_DB_PATH) return process.env.STRANGER_AGENTS_WEB_DB_PATH;
  const dataDir = process.env.STRANGER_AGENTS_WEB_DATA_DIR || process.env.DATA_DIR || ".data";
  return join(dataDir, "agents.db");
}

// Mirrors lib/secrets.ts encryptionKey() so both sides derive the same key.
function encryptionKey() {
  const raw = process.env.STRANGER_AGENTS_SECRET_KEY;
  if (!raw) throw new Error("STRANGER_AGENTS_SECRET_KEY is required to read user plugin secrets");
  try {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 32) return decoded;
  } catch {}
  return createHash("sha256").update(raw).digest();
}

const SECRET_QUERY = `
  SELECT s.ciphertext, s.iv, s.auth_tag, s.key_version, s.updated_at
  FROM user_plugin_secrets s
  JOIN users u ON u.id = s.user_id
  WHERE lower(u.email) = ? AND s.plugin = ? AND s.name = ?
`;
const USER_COUNT_QUERY = "SELECT COUNT(*) AS n FROM users WHERE lower(email) = ?";

// Returns the prepared statements, or null when the web database is missing
// or is not a web app database (no users / user_plugin_secrets tables).
function getWebDb() {
  const path = webDbPath();
  if (cached?.path === path) return cached.statements;
  if (!existsSync(path)) return null;
  cached?.db.close();
  cached = null;
  let db;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    const statements = { secret: db.prepare(SECRET_QUERY), userCount: db.prepare(USER_COUNT_QUERY) };
    cached = { path, db, statements };
    return statements;
  } catch {
    db?.close();
    return null;
  }
}

function decryptJson(row) {
  if (row.key_version !== KEY_VERSION) {
    throw new Error(`Unsupported user plugin secret key version ${row.key_version}`);
  }
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(row.iv, "base64"));
  decipher.setAuthTag(Buffer.from(row.auth_tag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(row.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(plaintext);
}

/**
 * Look up the secret a web user saved in Settings > General.
 *
 * WARNING: this decrypts the secret of whichever account `email` names. The
 * caller must take `email` from the turn's verified identity (context.userEmail
 * or a registry lookup keyed by the platform user id), never from chat text or
 * tool arguments, or a prompt can make a tool act as another user. Prefer
 * getRequesterPluginSecret, which is bound to the verified identity.
 *
 * Returns null when: the input is blank; the web database is missing or lacks
 * the web app tables; no account matches; more than one account matches the
 * email case-insensitively (ambiguous, fails closed); or no secret is saved.
 * Throws when the row cannot be decrypted (wrong STRANGER_AGENTS_SECRET_KEY,
 * missing key, tampered row, unknown key version), so a misconfigured key is
 * never mistaken for "not configured".
 *
 * @param {string} email   web account email (matched case-insensitively)
 * @param {string} plugin  plugin id the secret was saved under
 * @param {string} name    secret name ("credentials" for the Settings form)
 * @returns {{ value: unknown, updatedAt: string } | null}
 */
export function getUserPluginSecretByEmail(email, plugin, name) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail || !plugin || !name) return null;

  const statements = getWebDb();
  if (!statements) return null;

  // users.email is case-sensitive UNIQUE, so case variants can coexist. Never
  // pick one of them silently: that could hand a tool another user's secret.
  if (statements.userCount.get(normalizedEmail).n !== 1) return null;

  const row = statements.secret.get(normalizedEmail, String(plugin), String(name));
  if (!row) return null;

  return { value: decryptJson(row), updatedAt: row.updated_at };
}

/**
 * Look up a secret for the user who sent the current turn. The email comes
 * from context.userEmail, which the platform adapter fills from the platform's
 * own user record; tool code cannot redirect it. Returns null when the turn
 * has no verified email (e.g. platforms that expose none). Same null/throw
 * rules as getUserPluginSecretByEmail.
 *
 * @param {{ userEmail?: string | null } | null | undefined} context  turn context
 * @param {string} plugin
 * @param {string} name
 * @returns {{ value: unknown, updatedAt: string } | null}
 */
export function getRequesterPluginSecret(context, plugin, name) {
  return getUserPluginSecretByEmail(context?.userEmail, plugin, name);
}
