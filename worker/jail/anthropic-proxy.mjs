#!/usr/bin/env node
// Claude credential proxy for jailed jobs: forwards /v1/* over a unix socket to the Anthropic API with the host's OAuth token.
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const UPSTREAM = "api.anthropic.com";
const OAUTH_BETA = "oauth-2025-04-20";
const EXPIRY_MARGIN_MS = 60_000;
const DROP_HEADERS = new Set([
  "host", "authorization", "x-api-key", "connection", "keep-alive", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length",
]);

/**
 * The bearer token to inject: CLAUDE_CODE_OAUTH_TOKEN (a long-lived token from `claude setup-token`),
 * else the access token in the host's credentials file, read fresh on every request.
 * @param {{ env?: Record<string, string | undefined>, credsPath?: string, now?: number }} [opts]
 * @returns {{ token?: string, error?: string }}
 */
export function hostToken({ env = process.env, credsPath, now = Date.now() } = {}) {
  const fixed = env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (fixed) return { token: fixed };
  const path = credsPath || join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json");
  let oauth;
  try {
    oauth = JSON.parse(fs.readFileSync(path, "utf8"))?.claudeAiOauth;
  } catch {
    return { error: `no Claude login on the worker host (${path} is missing or unreadable)` };
  }
  if (!oauth?.accessToken) return { error: "the worker host's Claude login has no access token" };
  if (typeof oauth.expiresAt === "number" && oauth.expiresAt - EXPIRY_MARGIN_MS < now) {
    return { error: "the worker host's Claude login token has expired; run claude on the host (or set CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token` for the worker) so it is refreshed" };
  }
  return { token: oauth.accessToken };
}

/**
 * Request headers to send upstream: the job's own minus credentials and hop-by-hop headers, plus the host token.
 * @param {Record<string, string | string[] | undefined>} incoming
 * @param {string} token
 * @returns {Record<string, string | string[]>}
 */
export function upstreamHeaders(incoming, token) {
  /** @type {Record<string, string | string[]>} */
  const out = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined || DROP_HEADERS.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  const betas = String(out["anthropic-beta"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!betas.includes(OAUTH_BETA)) betas.push(OAUTH_BETA);
  out["anthropic-beta"] = betas.join(",");
  out.authorization = `Bearer ${token}`;
  out.host = UPSTREAM;
  return out;
}

function deny(res, status, message) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type: status === 401 ? "authentication_error" : "permission_error", message } }));
}

/** @param {{ credsPath?: string, log?: (line: string) => void, upstream?: { host: string, port: number, agent?: import("node:https").Agent } }} [opts] */
export function createProxy({ credsPath, log = () => {}, upstream = { host: UPSTREAM, port: 443, agent: undefined } } = {}) {
  return http.createServer((req, res) => {
    const path = String(req.url || "/");
    // Claude Code's connectivity probe.
    if (path === "/api/hello" && (req.method === "HEAD" || req.method === "GET")) { res.writeHead(200).end(); return; }
    if (!path.startsWith("/v1/") || path.includes("..")) { log(`DENY ${req.method} ${path.slice(0, 120)}`); deny(res, 403, "only /v1/ API paths are proxied"); return; }
    const auth = hostToken({ credsPath });
    if (auth.error) { log(`NOAUTH ${auth.error}`); req.resume(); deny(res, 401, auth.error); return; }
    log(`${req.method} ${path.split("?")[0]}`);
    const up = https.request({
      host: upstream.host, port: upstream.port, agent: upstream.agent, servername: UPSTREAM,
      method: req.method, path, headers: upstreamHeaders(req.headers, auth.token),
    }, (r) => {
      const headers = { ...r.headers };
      delete headers.connection; delete headers["transfer-encoding"];
      res.writeHead(r.statusCode || 502, headers);
      r.pipe(res);
    });
    up.on("error", (e) => { if (!res.headersSent) deny(res, 502, `upstream error: ${e.message}`); else res.destroy(); });
    req.pipe(up);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sock = process.argv[2];
  const logPath = process.argv[3] || null;
  if (!sock) {
    console.error("usage: anthropic-proxy.mjs <socket-path> [log-path]");
    process.exit(2);
  }
  const log = (line) => { if (logPath) try { fs.appendFileSync(logPath, `${new Date().toISOString()} anthropic ${line}\n`); } catch {} };
  const server = createProxy({ credsPath: process.env.JOBS_CLAUDE_CREDENTIALS || undefined, log });
  try { fs.unlinkSync(sock); } catch {}
  server.listen(sock, () => { fs.chmodSync(sock, 0o600); console.log(`anthropic proxy on ${sock}`); });
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { server.close(); try { fs.unlinkSync(sock); } catch {} process.exit(0); });
}
