import { createHash, randomBytes } from "node:crypto";
import { getDb } from "@/lib/db";
import { getAppUrl } from "@/lib/auth";

// Sign-in ("Connect with …") for personal connections: the state and PKCE verifier for one
// attempt, bound to the person who started it, single use, ten minutes. Only the state's hash is
// the key; the verifier never leaves the server.

const MAX_AGE_MINUTES = 10;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const b64url = (b: Buffer) => b.toString("base64url");

/** Where the service sends the person back for `plugin`. */
export function connectionRedirectUri(plugin: string): string {
  return `${getAppUrl()}/api/manage/plugin-secrets/${encodeURIComponent(plugin)}/callback`;
}

/** Where the service sends an admin back for a shared connection (`settings:sharedSecrets`). */
export function sharedConnectionRedirectUri(plugin: string): string {
  return `${getAppUrl()}/api/manage/shared-secrets/${encodeURIComponent(plugin)}/callback`;
}

/** A new attempt: the state to send, and the S256 challenge for the verifier kept here. */
export function startConnectAttempt(userId: number, plugin: string): { state: string; codeChallenge: string } {
  const state = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(48));
  const db = getDb();
  db.prepare(`DELETE FROM connection_oauth_states WHERE created_at < datetime('now', ?)`).run(`-${MAX_AGE_MINUTES} minutes`);
  db.prepare("INSERT INTO connection_oauth_states (state_hash, user_id, plugin, code_verifier) VALUES (?, ?, ?, ?)")
    .run(hash(state), userId, plugin, verifier);
  return { state, codeChallenge: b64url(createHash("sha256").update(verifier).digest()) };
}

/**
 * Use up an attempt. The verifier, only when the state is known, fresh, for this plugin, and was
 * started by this same person (a link someone else started can't land on your account).
 */
export function finishConnectAttempt(state: string, userId: number, plugin: string): string | null {
  if (!state || state.length > 200) return null;
  const db = getDb();
  const row = db.prepare(`SELECT user_id, plugin, code_verifier, created_at >= datetime('now', ?) AS fresh FROM connection_oauth_states WHERE state_hash = ?`)
    .get(`-${MAX_AGE_MINUTES} minutes`, hash(state)) as { user_id: number; plugin: string; code_verifier: string; fresh: number } | undefined;
  if (!row) return null;
  db.prepare("DELETE FROM connection_oauth_states WHERE state_hash = ?").run(hash(state));
  return row.fresh === 1 && row.user_id === userId && row.plugin === plugin ? row.code_verifier : null;
}
