/**
 * GET|POST|PUT|PATCH /api/connection-proxy/<key>/<plugin>/<path>
 *
 * A session pane's way to a personal connection or workspace-scoped proxy
 * (lib/sessions/connection-proxy.ts). Loopback only: server.mjs stamps x-agents-loopback
 * with a per-boot value, behind `sessions.connections`. The pane key names the person who
 * started the pane (and its workspace, for workspace-scoped proxies); credentials are added
 * here after `check` approves the request. Nothing about credentials goes back to the pane,
 * and only method and path are logged.
 */
import { getDb } from "@/lib/db";
import { isFeatureEnabled } from "@/lib/features";
import type { PluginSessionRequest, WorkspaceProxyCheckResult, WorkspaceProxyRequest } from "@/lib/plugins/types";
import { getSharedPluginSecret, getUserPluginSecret } from "@/lib/secrets";
import { isLoopbackStamp } from "@/lib/sessions/github-grants";
import { connectionUpstreamUrl, logConnectionCall, MAX_KEY_AGE_HOURS, pickUpstream, resolveConnectionKey, sessionConnectionForms, workspaceSessionProxies } from "@/lib/sessions/connection-proxy";
import { runAsServerKeys } from "@/lib/sessions/herdr.js";
import { canUseWorkspaceSessions, readSessionsConfig } from "@/lib/sessions/workspace-config";
import { getWorkspace } from "@/lib/workspaces";

type Ctx = { params: Promise<{ key: string; path: string[] }> };

const DEFAULT_MAX_BODY = 10 * 1024 * 1024;
const DEFAULT_HEADER_TIMEOUT_MS = 60_000;
const BASE_REQUEST_HEADERS = ["content-type", "accept", "user-agent"];
const BASE_RESPONSE_HEADERS = ["content-type"];

const text = (body: string, status: number) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

async function readCheckedBody(request: Request, maxBody: number, log: (status: number) => void): Promise<Buffer | null | Response> {
  if (request.method === "GET" || request.method === "HEAD") return null;
  if (Number(request.headers.get("content-length") || 0) > maxBody) {
    log(413);
    return text("Request body too large.\n", 413);
  }
  const buf = Buffer.from(await request.arrayBuffer());
  if (buf.length > maxBody) {
    log(413);
    return text("Request body too large.\n", 413);
  }
  return buf.length ? buf : null;
}

async function forwardProxyRequest(opts: {
  request: Request;
  method: string;
  label: string;
  plugin: string;
  upstream: string;
  body: Buffer | null;
  forwardRequestHeaders?: string[];
  forwardResponseHeaders?: string[];
  timeoutMs?: number;
  reconnectHint?: string;
  buildHeaders: () => Promise<Record<string, string>>;
  done: (status: number) => void;
}): Promise<Response> {
  const headers = new Headers();
  for (const h of [...BASE_REQUEST_HEADERS, ...(opts.forwardRequestHeaders ?? [])]) {
    const v = opts.request.headers.get(h);
    if (v) headers.set(h, v);
  }
  if (!headers.has("user-agent")) headers.set("user-agent", "stranger-agents-connection-proxy");
  let auth: Record<string, string>;
  try {
    auth = await opts.buildHeaders();
  } catch (err) {
    opts.done(502);
    console.warn(`[connection-proxy] ${opts.plugin} credentials failed:`, err instanceof Error ? err.message : err);
    return text(`Couldn't sign in to ${opts.label} with the saved credentials. ${opts.reconnectHint ?? "Ask the person to reconnect it in Settings."}\n`, 502);
  }
  for (const [h, v] of Object.entries(auth)) headers.set(h, v);

  // Enforce timeout only while waiting for upstream headers so large streaming bodies aren't cut off mid-transfer.
  const ac = new AbortController();
  const onAbort = () => ac.abort(opts.request.signal.reason);
  if (opts.request.signal.aborted) ac.abort(opts.request.signal.reason);
  else opts.request.signal.addEventListener("abort", onAbort, { once: true });
  const headerMs = opts.timeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS;
  const timer = setTimeout(() => ac.abort(new Error(`Upstream header timeout after ${headerMs}ms`)), headerMs);

  let res: Response;
  try {
    res = await fetch(opts.upstream, {
      method: opts.method,
      headers,
      body: opts.body ? new Uint8Array(opts.body) : undefined,
      // A redirect would carry the credentials somewhere `check` never saw.
      redirect: "manual",
      signal: ac.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    opts.request.signal.removeEventListener("abort", onAbort);
    opts.done(502);
    console.warn(`[connection-proxy] ${opts.plugin} upstream failed:`, err instanceof Error ? err.message : err);
    return text(`Couldn't reach ${opts.label}.\n`, 502);
  }
  clearTimeout(timer);
  opts.done(res.status);
  if (res.status >= 300 && res.status < 400) {
    return text(`${opts.label} answered with a redirect (${res.status}). Its configured URL may need updating; ask an admin.\n`, 502);
  }
  const out = new Headers();
  // Node fetch decompresses gzip/br upstream responses, so upstream Content-Length is the compressed size.
  const compressed = !!res.headers.get("content-encoding");
  for (const h of [...BASE_RESPONSE_HEADERS, ...(opts.forwardResponseHeaders ?? [])]) {
    if (compressed && h.toLowerCase() === "content-length") continue;
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(res.body, { status: res.status, headers: out });
}

function loadUserSecret(userId: number, plugin: string): Record<string, string> | undefined {
  try {
    return getUserPluginSecret<Record<string, string>>(userId, plugin, "credentials")?.value;
  } catch {
    return undefined;
  }
}

function loadSharedSecret(plugin: string): Record<string, string> | undefined {
  try {
    return getSharedPluginSecret<Record<string, string>>(plugin, "credentials")?.value;
  } catch {
    return undefined;
  }
}

function loadSharedSettings(plugin: string): Record<string, string> | undefined {
  try {
    return getSharedPluginSecret<Record<string, string>>(plugin, "settings")?.value;
  } catch {
    return undefined;
  }
}

async function handle(request: Request, ctx: Ctx): Promise<Response> {
  if (!isLoopbackStamp(request.headers.get("x-agents-loopback")) || !isFeatureEnabled("sessions.connections")) return text("Not found\n", 404);
  const { key, path: segments } = await ctx.params;
  const who = resolveConnectionKey(key);
  if (!who) return text("Not found\n", 404);
  if (who.expired) {
    logConnectionCall({ userId: who.userId, threadId: who.threadId, plugin: segments[0] ?? "", method: request.method, target: segments.slice(1).join("/"), status: 403 });
    return text(`This session's connection key expired (${MAX_KEY_AGE_HOURS} hours). Ask the person to resume or restart the session for a fresh one.\n`, 403);
  }
  const [plugin, ...rest] = segments;
  const path = rest.join("/");
  const method = request.method;
  const log = (status: number) => logConnectionCall({ userId: who.userId, threadId: who.threadId, plugin: plugin ?? "", method, target: path, status });
  const url = new URL(request.url);

  const form = sessionConnectionForms().find((f) => f.plugin === plugin);
  if (form?.session) {
    const access = form.session;
    const values = loadUserSecret(who.userId, form.plugin);
    if (!values) {
      log(403);
      return text(`${form.label} isn't connected for the person who started this session. Ask them to add it under Settings → General, then try again.\n`, 403);
    }
    const picked = pickUpstream(access.upstream, path);
    const upstream = picked && connectionUpstreamUrl(picked.base, picked.path, url.search);
    if (!picked || !upstream) {
      log(403);
      return text("That path isn't allowed through the session proxy.\n", 403);
    }
    const bodyOrErr = await readCheckedBody(request, access.maxBodyBytes ?? DEFAULT_MAX_BODY, log);
    if (bodyOrErr instanceof Response) return bodyOrErr;
    const proxied: PluginSessionRequest = { method, path: picked.path, service: picked.service, search: url.search, contentType: request.headers.get("content-type"), body: bodyOrErr, values };
    const done = (status: number) => {
      log(status);
      try { access.onResult?.(proxied, status); } catch (err) { console.warn(`[connection-proxy] ${form.plugin} onResult failed:`, err instanceof Error ? err.message : err); }
    };
    let refusal: string | null;
    try {
      refusal = await access.check(proxied);
    } catch (err) {
      console.warn(`[connection-proxy] ${form.plugin} check failed:`, err instanceof Error ? err.message : err);
      refusal = "Couldn't check that request with the service. Try again.";
    }
    if (refusal) {
      log(403);
      return text(`${refusal.replace(/\s+$/, "")}\n`, 403);
    }
    return forwardProxyRequest({
      request,
      method,
      label: form.label,
      plugin: form.plugin,
      upstream,
      body: bodyOrErr,
      forwardRequestHeaders: access.forwardRequestHeaders,
      forwardResponseHeaders: access.forwardResponseHeaders,
      timeoutMs: access.timeoutMs,
      buildHeaders: async () => access.headers(values),
      done,
    });
  }

  const wsProxy = workspaceSessionProxies().find((p) => p.id === plugin);
  if (!wsProxy) return text("Not found\n", 404);
  if (!who.workspaceId) {
    log(403);
    return text("This session is not bound to a workspace with proxy access.\n", 403);
  }
  const ws = getWorkspace(who.workspaceId);
  if (!ws || ws.status !== "ready" || !readSessionsConfig(ws).proxies?.includes(wsProxy.id)) {
    log(403);
    return text(`${wsProxy.label} isn't enabled for this workspace.\n`, 403);
  }
  const userRow = getDb().prepare("SELECT email, role FROM users WHERE id = ?").get(who.userId) as { email?: string; role?: string } | undefined;
  if (!userRow?.email) {
    log(403);
    return text("Couldn't resolve the signed-in user for this session.\n", 403);
  }
  let runAs: string[] = [];
  try { runAs = runAsServerKeys(); } catch { runAs = []; }
  if (!canUseWorkspaceSessions(ws, { userId: who.userId, isAdmin: userRow.role === "admin" }, runAs)) {
    log(403);
    return text(`You no longer have session access to ${ws.name}.\n`, 403);
  }
  const callerEmail = userRow.email;
  let values: Record<string, string> | undefined;
  let settings: Record<string, string> | undefined;
  if (wsProxy.sharedSecretPlugin) {
    values = loadSharedSecret(wsProxy.sharedSecretPlugin);
    if (!values) {
      log(403);
      return text(`${wsProxy.label} isn't connected yet. Ask an admin to connect it under Settings → General, then try again.\n`, 403);
    }
    settings = loadSharedSettings(wsProxy.sharedSecretPlugin);
  } else if (wsProxy.userSecretPlugin) {
    values = loadUserSecret(who.userId, wsProxy.userSecretPlugin);
    if (!values) {
      log(403);
      return text(`${wsProxy.label} isn't connected for the person who started this session. Ask them to add it under Settings → General, then try again.\n`, 403);
    }
  }
  const picked = pickUpstream(wsProxy.upstream, path);
  const initialUpstream = picked && connectionUpstreamUrl(picked.base, picked.path, url.search);
  if (!picked || !initialUpstream) {
    log(403);
    return text("That path isn't allowed through the session proxy.\n", 403);
  }
  const bodyOrErr = await readCheckedBody(request, wsProxy.maxBodyBytes ?? DEFAULT_MAX_BODY, log);
  if (bodyOrErr instanceof Response) return bodyOrErr;

  const proxied: WorkspaceProxyRequest = {
    method,
    path: picked.path,
    service: picked.service,
    search: url.search,
    contentType: request.headers.get("content-type"),
    body: bodyOrErr,
    userId: who.userId,
    email: callerEmail,
    threadId: who.threadId,
    workspaceId: who.workspaceId,
    values,
    ...(settings ? { settings } : {}),
  };
  const done = (status: number) => {
    log(status);
    try { wsProxy.onResult?.(proxied, status); } catch (err) { console.warn(`[connection-proxy] ${wsProxy.id} onResult failed:`, err instanceof Error ? err.message : err); }
  };

  let checkResult: WorkspaceProxyCheckResult;
  try {
    checkResult = await wsProxy.check(proxied);
  } catch (err) {
    console.warn(`[connection-proxy] ${wsProxy.id} check failed:`, err instanceof Error ? err.message : err);
    checkResult = "Couldn't check that request with the service. Try again.";
  }
  if (typeof checkResult === "string") {
    log(403);
    return text(`${checkResult.replace(/\s+$/, "")}\n`, 403);
  }
  if (checkResult && "error" in checkResult) {
    log(403);
    return text(`${checkResult.error.replace(/\s+$/, "")}\n`, 403);
  }

  let finalBody = bodyOrErr;
  let finalUpstream = initialUpstream;
  if (checkResult && ("body" in checkResult || "search" in checkResult)) {
    if (checkResult.body !== undefined) {
      if (method === "GET" || method === "HEAD") {
        console.warn(`[connection-proxy] ${wsProxy.id} check() returned a body for ${method} request`);
        log(502);
        return text(`${wsProxy.label} proxy error: cannot attach a body to ${method}.\n`, 502);
      }
      finalBody = checkResult.body;
      proxied.body = checkResult.body;
    }
    if (checkResult.search !== undefined) {
      const revalidated = connectionUpstreamUrl(picked.base, picked.path, checkResult.search);
      if (!revalidated) {
        log(403);
        return text("That query string isn't allowed through the session proxy.\n", 403);
      }
      finalUpstream = revalidated;
      proxied.search = checkResult.search;
    }
  }

  return forwardProxyRequest({
    request,
    method,
    label: wsProxy.label,
    plugin: wsProxy.id,
    upstream: finalUpstream,
    body: finalBody,
    forwardRequestHeaders: wsProxy.forwardRequestHeaders,
    forwardResponseHeaders: wsProxy.forwardResponseHeaders,
    timeoutMs: wsProxy.timeoutMs,
    reconnectHint: wsProxy.sharedSecretPlugin ? "Ask an admin to reconnect it in Settings." : undefined,
    buildHeaders: async () => wsProxy.headers({ userId: who.userId, email: callerEmail, values }),
    done,
  });
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
