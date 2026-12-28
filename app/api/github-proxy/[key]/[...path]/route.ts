/**
 * GET|POST|PATCH /api/github-proxy/<key>/github.com/<owner>/<repo>/<git smart-http path>
 * GET|POST|PATCH /api/github-proxy/<key>/api/<GitHub REST path>
 *
 * A session pane's way to GitHub (lib/sessions/github-grants.ts). Loopback only: server.mjs
 * stamps x-agents-loopback with a per-boot value (so `next dev` never serves it), behind
 * `sessions.github_grants`. The owner's token is added only
 * while they've lent GitHub to the session; pushes and API writes are refused otherwise.
 */
import { gitHubToken } from "@/lib/github-account";
import { isFeatureEnabled } from "@/lib/features";
import { isLoopbackStamp, logProxyCall, proxiedLocation, resolveProxyKey, upstreamFor } from "@/lib/sessions/github-grants";

type Ctx = { params: Promise<{ key: string; path: string[] }> };

const FORWARD_REQUEST = ["content-type", "accept", "content-encoding", "git-protocol", "user-agent", "x-github-api-version"];
const FORWARD_RESPONSE = ["content-type", "cache-control", "link", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "x-github-request-id"];
const NOT_LENT = "GitHub isn't lent to this session. Ask the person to click \"Lend GitHub\" in the chat, then try again.\n";

const text = (body: string, status: number) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

async function handle(request: Request, ctx: Ctx): Promise<Response> {
  if (!isLoopbackStamp(request.headers.get("x-agents-loopback")) || !isFeatureEnabled("sessions.github_grants")) return text("Not found\n", 404);
  const { key, path } = await ctx.params;
  const who = resolveProxyKey(key);
  if (!who) return text("Not found\n", 404);
  const url = new URL(request.url);
  const up = upstreamFor(request.method, path.join("/"), url.search);
  const target = `${request.method} ${path.join("/")}`;
  if (!up) {
    logProxyCall({ userId: who.userId, threadId: who.threadId, method: request.method, target, authed: false, status: 403 });
    return text("That GitHub call isn't allowed through the session proxy.\n", 403);
  }
  const token = who.lent ? gitHubToken(who.userId) : null;
  if (!token && (up.push || (up.kind === "api" && request.method !== "GET"))) {
    logProxyCall({ userId: who.userId, threadId: who.threadId, method: request.method, target, authed: false, status: 403 });
    return text(NOT_LENT, 403);
  }
  const headers = new Headers();
  for (const h of FORWARD_REQUEST) { const v = request.headers.get(h); if (v) headers.set(h, v); }
  if (!headers.has("user-agent")) headers.set("user-agent", "stranger-agents-github-proxy");
  if (token) headers.set("authorization", up.kind === "git" ? `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` : `Bearer ${token}`);
  let res: Response;
  try {
    res = await fetch(up.url, {
      method: request.method,
      headers,
      body: request.method === "GET" ? undefined : request.body,
      redirect: "manual",
      // A lent call (a push mid-stream included) ends when the window does.
      ...(token && who.lentUntil ? { signal: AbortSignal.timeout(Math.max(1000, who.lentUntil - Date.now())) } : {}),
      // Streams git packs both ways without buffering.
      ...(request.method === "GET" ? {} : { duplex: "half" }),
    } as RequestInit);
  } catch (err) {
    logProxyCall({ userId: who.userId, threadId: who.threadId, method: request.method, target, authed: !!token, status: 502 });
    console.warn("[github-proxy] upstream failed:", err instanceof Error ? err.message : err);
    return text("Couldn't reach GitHub.\n", 502);
  }
  logProxyCall({ userId: who.userId, threadId: who.threadId, method: request.method, target, authed: !!token, status: res.status });
  // A 401 would make git ask for a password; say what to do instead.
  if (res.status === 401) return text(token ? "GitHub refused the lent token (expired or missing access to this repo?).\n" : NOT_LENT, 403);
  const out = new Headers();
  for (const h of FORWARD_RESPONSE) { const v = res.headers.get(h); if (v) out.set(h, v); }
  const location = proxiedLocation(res.headers.get("location"), key);
  if (location) out.set("location", location);
  return new Response(res.body, { status: res.status, headers: out });
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
