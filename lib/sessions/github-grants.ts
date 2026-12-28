import { createHash, randomBytes } from "node:crypto";
import { getDb } from "@/lib/db";
import { isFeatureEnabled } from "@/lib/features";
import { commitIdentity } from "@/lib/github-account";

// Lending GitHub to a session. Each local session pane gets a proxy key in its env; git and
// the GitHub API reach github.com through /api/github-proxy/<key>/…, where the app adds the
// owner's saved token only while they've lent it (expires_at in the future).

export const MAX_GRANT_MINUTES = 8 * 60;
export const PROXY_PREFIX = "/api/github-proxy";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const nowSql = () => new Date().toISOString().replace("T", " ").slice(0, 19);

export type GrantStatus = { lent: boolean; expiresAt: string | null };

/** A fresh proxy key for this session's new pane (an earlier pane's key stops working; any lent window is kept). */
export function issueProxyKey(threadId: string, userId: number): string {
  const key = randomBytes(24).toString("base64url");
  getDb()
    .prepare(`INSERT INTO session_github_grants (thread_id, user_id, secret_hash) VALUES (?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET secret_hash = excluded.secret_hash,
        expires_at = CASE WHEN session_github_grants.user_id = excluded.user_id THEN session_github_grants.expires_at ELSE NULL END,
        user_id = excluded.user_id`)
    .run(threadId, userId, hash(key));
  return key;
}

export function grantStatus(threadId: string): GrantStatus {
  const row = getDb().prepare("SELECT expires_at FROM session_github_grants WHERE thread_id = ?").get(threadId) as { expires_at: string | null } | undefined;
  const lent = !!row?.expires_at && row.expires_at > nowSql();
  return { lent, expiresAt: lent ? row!.expires_at : null };
}

/**
 * Lend GitHub to the session for `minutes` more: from the end of a live window, else from now,
 * never past MAX_GRANT_MINUTES from now. False when the session has no proxy key (started
 * before the flag, remote, or closed).
 */
export function lendGitHub(threadId: string, userId: number, minutes: number): boolean {
  const m = Math.max(1, Math.min(MAX_GRANT_MINUTES, Math.round(minutes)));
  const now = Date.now();
  const row = getDb().prepare("SELECT expires_at FROM session_github_grants WHERE thread_id = ? AND user_id = ?").get(threadId, userId) as { expires_at: string | null } | undefined;
  if (!row) return false;
  const current = row.expires_at ? Date.parse(row.expires_at.replace(" ", "T") + "Z") : 0;
  const until = Math.min(Math.max(now, current) + m * 60_000, now + MAX_GRANT_MINUTES * 60_000);
  const expires = new Date(until).toISOString().replace("T", " ").slice(0, 19);
  return getDb().prepare("UPDATE session_github_grants SET expires_at = ? WHERE thread_id = ? AND user_id = ?").run(expires, threadId, userId).changes > 0;
}

/** The session's pane is gone (closed, gone, or replaced by an adopted pane with no proxy env): its key stops working. */
export function forgetProxyKey(threadId: string): void {
  getDb().prepare("DELETE FROM session_github_grants WHERE thread_id = ?").run(threadId);
}

/** The pane moved to another chat (continued after /clear): its key and window go with it. */
export function moveProxyKey(fromThreadId: string, toThreadId: string): void {
  const db = getDb();
  db.prepare("DELETE FROM session_github_grants WHERE thread_id = ?").run(toThreadId);
  db.prepare("UPDATE session_github_grants SET thread_id = ? WHERE thread_id = ?").run(toThreadId, fromThreadId);
}

export function stopLending(threadId: string): void {
  getDb().prepare("UPDATE session_github_grants SET expires_at = NULL WHERE thread_id = ?").run(threadId);
}

/** Who a proxy key belongs to, and whether GitHub is lent right now. */
export function resolveProxyKey(key: string): { threadId: string; userId: number; lent: boolean; lentUntil: number | null } | null {
  if (!key || key.length > 100) return null;
  const row = getDb().prepare("SELECT thread_id, user_id, expires_at FROM session_github_grants WHERE secret_hash = ?").get(hash(key)) as { thread_id: string; user_id: number; expires_at: string | null } | undefined;
  if (!row) return null;
  const lent = !!row.expires_at && row.expires_at > nowSql();
  return { threadId: row.thread_id, userId: row.user_id, lent, lentUntil: lent ? Date.parse(row.expires_at!.replace(" ", "T") + "Z") : null };
}

const LOG_RETENTION_DAYS = 90;
let logWrites = 0;

export function logProxyCall(entry: { userId: number | null; threadId: string | null; method: string; target: string; authed: boolean; status: number | null }) {
  try {
    const db = getDb();
    db.prepare("INSERT INTO github_proxy_log (user_id, thread_id, method, target, authed, status) VALUES (?, ?, ?, ?, ?, ?)")
      .run(entry.userId, entry.threadId, entry.method, entry.target.slice(0, 300), entry.authed ? 1 : 0, entry.status);
    // Pruned every few hundred writes rather than on a schedule.
    if (logWrites++ % 500 === 0) db.prepare(`DELETE FROM github_proxy_log WHERE ts < datetime('now', '-${LOG_RETENTION_DAYS} days')`).run();
  } catch (err) {
    console.warn("[github-proxy] log failed:", err instanceof Error ? err.message : err);
  }
}

/** True when server.mjs stamped this request as coming straight from this machine. */
export function isLoopbackStamp(value: string | null): boolean {
  const stamp = process.env.STRANGER_AGENTS_LOOPBACK_STAMP;
  return !!stamp && stamp.length >= 32 && value === stamp;
}

/**
 * GitHub redirects (a renamed or moved repo) pointed back through this session's proxy, so git
 * stays on it; other locations are dropped.
 */
export function proxiedLocation(location: string | null, key: string): string | null {
  if (!location) return null;
  let u: URL;
  try { u = new URL(location); } catch { return null; }
  if (u.protocol !== "https:") return null;
  const base = `${proxyBase()}${PROXY_PREFIX}/${key}`;
  if (u.hostname === "github.com") return `${base}/github.com${u.pathname}${u.search}`;
  if (u.hostname === "api.github.com") return `${base}/api${u.pathname}${u.search}`;
  return null;
}

/** Where panes reach the app (loopback, the app's own port). */
export function proxyBase(): string {
  return process.env.STRANGER_AGENTS_LOCAL_URL || `http://127.0.0.1:${process.env.PORT || 3000}`;
}

/**
 * Pane env for git. On any local server with the flag on: git's author/committer is the person
 * who started the session (env beats the server user's git config). Only on a server with its
 * own unix user (`runAs`): github.com remotes (https, scp-style, ssh://) are rewritten through
 * the proxy with `url.<proxy>.insteadOf`, and AGENTS_GITHUB_API points at api.github.com through
 * it. A pane running as the app's own user could read the app's DB and key, so every token.
 */
export function gitHubProxyEnv(threadId: string, userId: number, opts: { local: boolean; isolated: boolean; enabled?: () => boolean }): Record<string, string> {
  const enabled = opts.enabled ?? (() => isFeatureEnabled("sessions.github_grants"));
  if (!opts.local || !enabled()) return {};
  const who = commitIdentity(userId);
  const identity: Record<string, string> = who
    ? { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email }
    : {};
  if (!opts.isolated) return identity;
  const key = issueProxyKey(threadId, userId);
  const base = `${proxyBase()}${PROXY_PREFIX}/${key}`;
  return {
    ...identity,
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: `url.${base}/github.com/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: `url.${base}/github.com/.insteadOf`,
    GIT_CONFIG_VALUE_1: "git@github.com:",
    GIT_CONFIG_KEY_2: `url.${base}/github.com/.insteadOf`,
    GIT_CONFIG_VALUE_2: "ssh://git@github.com/",
    GIT_TERMINAL_PROMPT: "0",
    AGENTS_GITHUB_API: `${base}/api`,
  };
}

// ── What the proxy forwards ──

const REPO = String.raw`[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}`;
const GIT_PATH = new RegExp(String.raw`^${REPO}/(info/refs|git-upload-pack|git-receive-pack)$`);
const API_RULES: Array<[string, RegExp]> = [
  ["GET", /^(user|rate_limit)$/],
  ["GET", new RegExp(String.raw`^repos/${REPO}(/.*)?$`)],
  ["GET", /^search\/(issues|code|repositories)$/],
  ["POST", new RegExp(String.raw`^repos/${REPO}/(pulls|issues|forks)$`)],
  // No `reviews`: an approval would count toward branch protection as the lender.
  ["POST", new RegExp(String.raw`^repos/${REPO}/(issues|pulls)/\d+/(comments|requested_reviewers)$`)],
  ["PATCH", new RegExp(String.raw`^repos/${REPO}/(pulls|issues)/\d+$`)],
];

/**
 * The upstream URL for a proxied path, or null when it isn't allowed. `rest` is everything
 * after the key: `github.com/<owner>/<repo>[.git]/<smart-http path>` or `api/<REST path>`.
 * `push` marks a git push (needs the lent token; never sent unauthenticated).
 */
export function upstreamFor(method: string, rest: string, search: string): { url: string; kind: "git" | "api"; push: boolean } | null {
  // No encoded characters, dot segments, or empty segments: the URL GitHub sees must be exactly the path checked here.
  if (/[%\\]/.test(rest) || rest.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  const up = upstreamUrl(method, rest, search);
  if (!up) return null;
  const sent = new URL(up.url);
  const expected = up.kind === "git" ? `/${rest.slice("github.com/".length)}` : `/${rest.slice("api/".length)}`;
  return sent.pathname === expected ? up : null;
}

function upstreamUrl(method: string, rest: string, search: string): { url: string; kind: "git" | "api"; push: boolean } | null {
  if (rest.startsWith("github.com/")) {
    const path = rest.slice("github.com/".length);
    if (!GIT_PATH.test(path)) return null;
    if (method !== "GET" && method !== "POST") return null;
    const push = path.endsWith("/git-receive-pack") || /(^|&)service=git-receive-pack(&|$)/.test(search.replace(/^\?/, ""));
    return { url: `https://github.com/${path}${search}`, kind: "git", push };
  }
  if (rest.startsWith("api/")) {
    const path = rest.slice("api/".length);
    if (!API_RULES.some(([m, re]) => m === method && re.test(path))) return null;
    return { url: `https://api.github.com/${path}${search}`, kind: "api", push: false };
  }
  return null;
}
