import { createHash, randomBytes } from "node:crypto";
import { getDb } from "@/lib/db";
import { isFeatureEnabled } from "@/lib/features";
import { isUpstream, normalizeUserSecretForms, sessionEnvName } from "@/lib/plugin-secret-forms";
import { applyFilters } from "@/lib/plugins/hooks";
import type { PluginUserSecretForm, PluginWorkspaceProxy } from "@/lib/plugins/types";
import { proxyBase } from "./github-grants";

// Personal connections and workspace-scoped proxies in sessions. A form registered through
// "settings:userSecrets" with `session` access, or a workspace proxy registered through
// "sessions:proxies" and listed on the workspace's `meta.sessions.proxies`, is reachable from
// session panes at AGENTS_<ID>_API = <app>/api/connection-proxy/<pane key>/<id>. The route adds
// credentials on the way out, so the pane, its env, its command line and its transcript only ever
// hold the pane key: loopback-only, revoked when the pane goes or removed from the workspace.

export const CONNECTION_PROXY_PREFIX = "/api/connection-proxy";
/**
 * A pane key stops working this long after it was issued, even if the pane is still open: a
 * leaked key (a transcript, a process listing) has a hard end. Resuming the session issues a
 * fresh one. Long enough for a working day in one session.
 */
export const MAX_KEY_AGE_HOURS = 24;

const PROXY_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/** Registered forms with session access, hooks included (server only). */
export function sessionConnectionForms(registered: unknown = applyFilters("settings:userSecrets", [])): PluginUserSecretForm[] {
  return normalizeUserSecretForms(registered).filter((f) => !!f.session);
}

/** Registered workspace-scoped proxies with valid id, label, upstream, headers, and check (server only). */
export function workspaceSessionProxies(registered: unknown = applyFilters("sessions:proxies", [])): PluginWorkspaceProxy[] {
  if (!Array.isArray(registered)) return [];
  const seen = new Set<string>();
  const proxies: PluginWorkspaceProxy[] = [];
  for (const item of registered) {
    const p = item as Partial<PluginWorkspaceProxy> | null;
    if (!p || typeof p.id !== "string" || !PROXY_ID_RE.test(p.id) || seen.has(p.id)
      || typeof p.label !== "string" || !p.label.trim()
      || typeof p.headers !== "function" || typeof p.check !== "function"
      || !isUpstream(p.upstream)
      || (p.userSecretPlugin !== undefined && typeof p.userSecretPlugin !== "string")
      || (p.sharedSecretPlugin !== undefined && typeof p.sharedSecretPlugin !== "string")
      || (p.userSecretPlugin !== undefined && p.sharedSecretPlugin !== undefined)) {
      console.warn("[connection-proxy] Ignoring malformed sessions:proxies entry", typeof p?.id === "string" ? p.id : "");
      continue;
    }
    seen.add(p.id);
    proxies.push(p as PluginWorkspaceProxy);
  }
  return proxies;
}

/** A fresh key for this session's new pane; an earlier pane's key stops working. */
export function issueConnectionKey(threadId: string, userId: number, workspaceId: string | null = null): string {
  const key = randomBytes(24).toString("base64url");
  getDb()
    .prepare(`INSERT INTO session_connection_keys (thread_id, user_id, secret_hash, workspace_id) VALUES (?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET secret_hash = excluded.secret_hash, user_id = excluded.user_id, workspace_id = excluded.workspace_id, created_at = datetime('now')`)
    .run(threadId, userId, hash(key), workspaceId);
  return key;
}

/** The pane is gone (closed, failed to start, replaced): its key stops working. */
export function forgetConnectionKey(threadId: string): void {
  getDb().prepare("DELETE FROM session_connection_keys WHERE thread_id = ?").run(threadId);
}

/** The pane moved to another chat (continued after /clear): its key goes with it. */
export function moveConnectionKey(fromThreadId: string, toThreadId: string): void {
  const db = getDb();
  db.prepare("DELETE FROM session_connection_keys WHERE thread_id = ?").run(toThreadId);
  db.prepare("UPDATE session_connection_keys SET thread_id = ? WHERE thread_id = ?").run(toThreadId, fromThreadId);
}

/** Whose pane a key belongs to, its workspace (when bound), and whether it is past MAX_KEY_AGE_HOURS. */
export function resolveConnectionKey(key: string): { threadId: string; userId: number; workspaceId?: string; expired: boolean } | null {
  if (!key || key.length > 100) return null;
  const row = getDb()
    .prepare(`SELECT thread_id, user_id, workspace_id, created_at < datetime('now', ?) AS expired FROM session_connection_keys WHERE secret_hash = ?`)
    .get(`-${MAX_KEY_AGE_HOURS} hours`, hash(key)) as { thread_id: string; user_id: number; workspace_id: string | null; expired: number } | undefined;
  return row
    ? { threadId: row.thread_id, userId: row.user_id, ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}), expired: row.expired === 1 }
    : null;
}

/**
 * Drop keys that are past their age or whose chat has no open session (the app was down when
 * the pane went away, say). Run at startup; returns how many were removed.
 */
export function sweepConnectionKeys(): number {
  return getDb().prepare(`DELETE FROM session_connection_keys
    WHERE created_at < datetime('now', ?)
       OR thread_id NOT IN (SELECT thread_id FROM agent_sessions WHERE closed_at IS NULL)`)
    .run(`-${MAX_KEY_AGE_HOURS} hours`).changes;
}

/**
 * Pane env for personal connections and workspace-scoped proxies: one AGENTS_<ID>_API per
 * registered connection (personal) plus each workspace-scoped proxy listed in `workspaceProxies`.
 * Empty unless the flag is on, the server is local with its own unix user (a pane running as
 * the app's user could read the app's DB and key, so every saved credential), and a person
 * started the pane from a signed-in browser: API keys (crons, scripts, orchestrator workers)
 * never get connections.
 */
export function connectionProxyEnv(
  threadId: string,
  userId: number,
  opts: {
    local: boolean;
    isolated: boolean;
    interactive: boolean;
    workspaceId?: string | null;
    workspaceProxies?: string[];
    enabled?: () => boolean;
    forms?: PluginUserSecretForm[];
    proxies?: PluginWorkspaceProxy[];
  },
): Record<string, string> {
  const enabled = opts.enabled ?? (() => isFeatureEnabled("sessions.connections"));
  const active = opts.local && opts.isolated && opts.interactive && enabled();
  const forms = active ? opts.forms ?? sessionConnectionForms() : [];
  const formEnvNames = new Set(forms.map((f) => sessionEnvName(f.plugin)));
  const allowedProxies = new Set(opts.workspaceProxies ?? []);
  const proxies = active && opts.workspaceId && allowedProxies.size
    ? (opts.proxies ?? workspaceSessionProxies()).filter((p) => allowedProxies.has(p.id) && !formEnvNames.has(sessionEnvName(p.id)))
    : [];
  if (!forms.length && !proxies.length) {
    // A key an earlier pane of this chat left behind must not outlive this start.
    forgetConnectionKey(threadId);
    return {};
  }
  const key = issueConnectionKey(threadId, userId, opts.workspaceId ?? null);
  const base = `${proxyBase()}${CONNECTION_PROXY_PREFIX}/${key}`;
  return Object.fromEntries([
    ...forms.map((f) => [sessionEnvName(f.plugin), `${base}/${f.plugin}`]),
    ...proxies.map((p) => [sessionEnvName(p.id), `${base}/${p.id}`]),
  ]);
}

/**
 * Which upstream a proxied path goes to: the single URL, or for a map of services the one the
 * first segment names (the rest is the path). Null for an unknown service.
 */
export function pickUpstream(upstream: string | Record<string, string>, path: string): { base: string; path: string; service?: string } | null {
  if (typeof upstream === "string") return { base: upstream, path };
  const [service, ...rest] = path.split("/");
  return Object.hasOwn(upstream, service) ? { base: upstream[service], path: rest.join("/"), service } : null;
}

/**
 * The upstream URL for a proxied path, or null when the path isn't plain. No encoded
 * characters, backslashes, dot or empty segments: the path the service sees is exactly the
 * one `check` approved.
 */
export function connectionUpstreamUrl(upstream: string, path: string, search: string): string | null {
  if (!path || /[%\\]/.test(path) || path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  const base = upstream.replace(/\/+$/, "");
  let url: URL;
  try { url = new URL(`${base}/${path}${search}`); } catch { return null; }
  const expected = `${new URL(base).pathname.replace(/\/+$/, "")}/${path}`;
  return url.pathname === expected && url.origin === new URL(base).origin ? url.toString() : null;
}

const LOG_RETENTION_DAYS = 90;
let logWrites = 0;

/** Method and path only: never headers, query strings or bodies. */
export function logConnectionCall(entry: { userId: number | null; threadId: string | null; plugin: string; method: string; target: string; status: number | null }) {
  try {
    const db = getDb();
    db.prepare("INSERT INTO connection_proxy_log (user_id, thread_id, plugin, method, target, status) VALUES (?, ?, ?, ?, ?, ?)")
      .run(entry.userId, entry.threadId, entry.plugin.slice(0, 64), entry.method.slice(0, 10), entry.target.slice(0, 300), entry.status);
    if (logWrites++ % 500 === 0) db.prepare(`DELETE FROM connection_proxy_log WHERE ts < datetime('now', '-${LOG_RETENTION_DAYS} days')`).run();
  } catch (err) {
    console.warn("[connection-proxy] log failed:", err instanceof Error ? err.message : err);
  }
}
