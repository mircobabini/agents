/**
 * Custom server: Next.js request handler + /api/pty WebSocket terminal.
 *
 * `next start` cannot handle WebSocket upgrades, so the workspace terminal
 * requires this thin wrapper. Everything except
 * the /api/pty upgrade path is handed straight to Next — proxy.ts auth and
 * all routes behave exactly as under `next start`.
 *
 * Terminal protocol:
 *   client → server  binary frames: raw keystrokes for the PTY
 *   client → server  text frames:   JSON control, e.g. {"t":"resize","cols":120,"rows":30}
 *   server → client  text frames:   raw PTY output
 *
 * Auth on upgrade: fg-session JWT cookie (same secret as proxy.ts) + a fresh
 * admin-role check against the users table. PTY runs as the service user with
 * cwd = the workspace root. Admin-only by design — no further OS jail in v1.
 * Workspaces on another herdr server get no PTY here (their terminal is a herdr
 * pane run as that server's user), and non-admins never get one.
 *
 * NOTE: node-pty and better-sqlite3 are native modules. This server runs on
 * the same Node major used by the service — always install with that npm so
 * the binaries match (see AGENTS.md).
 */
import { createServer } from "node:http";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import next from "next";
import nextEnv from "@next/env";

const { loadEnvConfig } = nextEnv;
import { WebSocketServer } from "ws";
import pty from "node-pty";
import { jwtVerify } from "jose";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { getBrowserSession } from "./lib/browser/manager.mjs";
import { ExtensionConnection, getRemoteTab, noteView } from "./lib/browser/remote.mjs";

const dev = process.env.NODE_ENV !== "production";
loadEnvConfig(process.cwd(), dev);

// Fail closed: a default/missing/short session secret makes every JWT
// fakeable. Must stay in sync with the check in config/app.ts.
const DEV_JWT_SECRET_FALLBACK = "agents-jwt-secret-change-in-prod";
const INSECURE_SECRETS = new Set([DEV_JWT_SECRET_FALLBACK, "change-me-in-prod"]);
const rawSecret = process.env.STRANGER_AGENTS_JWT_SECRET || "";
if (!dev && (INSECURE_SECRETS.has(rawSecret) || rawSecret.length < 32)) {
  console.error("STRANGER_AGENTS_JWT_SECRET must be set to a strong random value in production (32+ characters). Generate one with: openssl rand -base64 32");
  process.exit(1);
}

const port = parseInt(process.env.PORT || "3018", 10);
const hostname = process.env.HOST || "0.0.0.0";

const DATA_DIR = process.env.DATA_DIR || ".data";
const JWT_SECRET = new TextEncoder().encode(
  process.env.STRANGER_AGENTS_JWT_SECRET || DEV_JWT_SECRET_FALLBACK,
);
const COOKIE_NAME = "fg-session";

// ─── DB (read-mostly; separate connection from the Next process pool) ───

function dbPath() {
  const paths = ["agents.db", "autobrew.db"].map((name) => join(DATA_DIR, name));
  return paths.find((path) => existsSync(path)) ?? paths[0];
}

let db = null;
function getDb() {
  if (!db) {
    db = new Database(dbPath());
    db.pragma("journal_mode = WAL");
  }
  return db;
}

// ─── Upgrade auth ───

function parseCookies(header) {
  const out = {};
  for (const part of (header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

/** Browsers always send Origin on WebSocket upgrades; only the app's own host may open a shell. */
function sameOriginUpgrade(req) {
  const origin = req.headers.origin;
  if (!origin || origin === "null") return false;
  let originHost;
  try { originHost = new URL(origin).host.toLowerCase(); } catch { return false; }
  const allowed = new Set(
    [req.headers.host, req.headers["x-forwarded-host"]]
      .filter(Boolean)
      .map((h) => String(h).split(",")[0].trim().toLowerCase()),
  );
  if (process.env.STRANGER_AGENTS_URL) {
    try { allowed.add(new URL(process.env.STRANGER_AGENTS_URL).host.toLowerCase()); } catch { /* ignore */ }
  }
  return allowed.has(originHost);
}

async function authorizeUpgrade(req) {
  if (!sameOriginUpgrade(req)) return null;
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!token) return null;
  let email;
  try {
    const { payload } = await jwtVerify(token, JWT_SECRET);
    email = payload.email;
  } catch {
    return null;
  }
  if (!email) return null;
  // Fresh role check — don't trust a stale JWT role claim for shell access.
  const row = getDb().prepare("SELECT role FROM users WHERE email = ?").get(email);
  if (!row || row.role !== "admin") return null;
  return { email };
}

/** Any signed-in user (fresh role from the DB), for the shared browser. */
async function authorizeUser(req) {
  if (!sameOriginUpgrade(req)) return null;
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!token) return null;
  let email;
  try {
    ({ payload: { email } } = await jwtVerify(token, JWT_SECRET));
  } catch {
    return null;
  }
  if (!email) return null;
  const row = getDb().prepare("SELECT id, role FROM users WHERE email = ?").get(email);
  return row ? { id: row.id, email, role: row.role } : null;
}

/**
 * Feature flag check for the custom server, which can't import lib/features.ts:
 * DB override, then STRANGER_AGENTS_FEATURES, then grandfathered; experimental
 * flags default off. A sub-feature is on only while its parent is.
 */
function featureOn(id, parent) {
  if (parent && !featureOn(parent)) return false;
  let row = null;
  try { row = getDb().prepare("SELECT enabled, grandfathered FROM feature_flags WHERE id = ?").get(id); } catch { /* table not created yet */ }
  if (row && row.enabled != null) return row.enabled === 1;
  for (const part of (process.env.STRANGER_AGENTS_FEATURES || "").split(",")) {
    const t = part.trim();
    if (t === id || t === `+${id}`) return true;
    if (t === `-${id}`) return false;
  }
  return row?.grandfathered === 1;
}
const browserFeatureOn = () => featureOn("browser", "workspace.views");
const extensionFeatureOn = () => browserFeatureOn() && featureOn("browser.extension");

function getReadyWorkspace(id) {
  if (!id) return null;
  const ws = getDb().prepare("SELECT * FROM workspaces WHERE id = ?").get(id);
  if (!ws || ws.status !== "ready" || !existsSync(ws.root_path)) return null;
  return ws;
}

/**
 * A workspace whose sessions run on another herdr server (meta.sessions.server) belongs
 * to that server's unix user: its Terminal view is a herdr shell pane there
 * (/api/workspaces/:id/terminal), never a shell as the service user.
 */
function onOtherHerdrServer(ws) {
  try {
    const server = JSON.parse(ws.meta || "{}")?.sessions?.server;
    return typeof server === "string" && server !== "" && server !== "default";
  } catch {
    return false;
  }
}

// ─── PTY bridge ───

const wss = new WebSocketServer({ noServer: true });
const terminals = new Set();

wss.on("connection", (ws, req, ctx) => {
  const shell = process.env.SHELL || "/bin/bash";
  let term;
  try {
    term = pty.spawn(shell, [], {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: ctx.workspace.root_path,
      env: { ...process.env, TERM: "xterm-256color" },
    });
  } catch (err) {
    ws.send(`\r\n[pty spawn failed: ${err.message}]\r\n`);
    ws.close();
    return;
  }
  terminals.add(term);
  console.log(`[pty] ${ctx.user.email} opened terminal in workspace ${ctx.workspace.id} (${ctx.workspace.root_path}), pid ${term.pid}`);

  try {
    getDb().prepare("UPDATE workspaces SET last_used_at = ? WHERE id = ?")
      .run(new Date().toISOString(), ctx.workspace.id);
  } catch { /* non-fatal */ }

  term.onData((data) => {
    if (ws.readyState === ws.OPEN) ws.send(data);
  });
  term.onExit(({ exitCode }) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(`\r\n[process exited with code ${exitCode}]\r\n`);
      ws.close();
    }
  });

  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      term.write(data.toString("utf8"));
      return;
    }
    try {
      const msg = JSON.parse(data.toString("utf8"));
      if (msg.t === "resize" && Number.isInteger(msg.cols) && Number.isInteger(msg.rows)) {
        term.resize(Math.min(Math.max(msg.cols, 10), 500), Math.min(Math.max(msg.rows, 4), 200));
      }
    } catch { /* malformed control frame — ignore */ }
  });

  const ping = setInterval(() => {
    if (ws.readyState === ws.OPEN) ws.ping();
  }, 30000);

  ws.on("close", () => {
    clearInterval(ping);
    terminals.delete(term);
    try { term.kill(); } catch { /* already dead */ }
    console.log(`[pty] ${ctx.user.email} closed terminal (workspace ${ctx.workspace.id})`);
  });
});

// ─── Server ───

const app = next({ dev });
const handle = app.getRequestHandler();

// ─── Shared browser stream ───

const browserWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

browserWss.on("connection", (ws, req, ctx) => {
  let session;
  try {
    if (ctx.remote) {
      // A tab shared from the user's own Chrome (extension), not a server browser.
      session = extensionFeatureOn() ? getRemoteTab(ctx.user.id, ctx.remote) : null;
      if (!session) throw new Error("That shared tab isn't available anymore.");
    } else {
      session = getBrowserSession({ dataDir: DATA_DIR, userId: ctx.user.id, profile: ctx.profile, restricted: ctx.user.role !== "admin" });
    }
  } catch (err) {
    ws.send(JSON.stringify({ type: "error", message: err.message }));
    ws.close();
    return;
  }
  const viewer = {
    sendJson: (m) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); },
    sendFrame: (buf) => { if (ws.readyState === ws.OPEN) ws.send(buf, { binary: true }); },
    buffered: () => ws.bufferedAmount,
    close: () => ws.close(),
  };
  console.log(`[browser] ${ctx.user.email} opened ${ctx.remote ? "shared tab" : "browser profile"} ${String(ctx.remote || ctx.profile).replace(/[^a-z0-9_-]/gi, "").slice(0, 40)}`);
  noteView(ctx.user.id, String(ctx.profile || "default").replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || "default", ctx.remote || null);
  session.addViewer(viewer).catch((err) => {
    console.error(`[browser] start failed: ${err.message}`);
    viewer.sendJson({ type: "error", message: "The browser couldn't start on the server." });
  });
  // Input is applied in order, so a click's down/up never overtake each other.
  // Mouse moves that pile up behind other work collapse to the newest one.
  let queue = Promise.resolve();
  let pendingMove = null;
  const enqueue = (fn) => { queue = queue.then(fn).catch((err) => console.error(`[browser] input failed: ${err.message}`)); };
  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg && msg.type === "mouse" && msg.action === "move") {
      const alreadyQueued = pendingMove !== null;
      pendingMove = msg;
      if (!alreadyQueued) enqueue(() => { const m = pendingMove; pendingMove = null; return m ? session.handle(m) : undefined; });
      return;
    }
    enqueue(() => session.handle(msg));
  });
  ws.on("close", () => { void session.removeViewer(viewer); });
});

// ─── "My Chrome" extension relay ───

const extWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

/** The user behind an fg_ key that carries the browser:extension scope. */
function extensionKeyUser(key) {
  if (typeof key !== "string" || !key.startsWith("fg_")) return null;
  const hash = createHash("sha256").update(key).digest("hex");
  const row = getDb().prepare("SELECT api_keys.id AS key_id, api_keys.scopes, users.id, users.email FROM api_keys JOIN users ON api_keys.user_id = users.id WHERE api_keys.key_hash = ?").get(hash);
  if (!row) return null;
  let scopes = [];
  try { scopes = JSON.parse(row.scopes || "[]"); } catch { /* none */ }
  if (!Array.isArray(scopes) || !scopes.includes("browser:extension")) return null;
  try { getDb().prepare("UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?").run(row.key_id); } catch { /* column may differ */ }
  return { id: row.id, email: row.email, keyId: row.key_id };
}

/** "Chrome on Mac" from the extension's User-Agent, to name paired browsers. */
function browserLabel(ua = "") {
  const name = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Chrome\//.test(ua) ? "Chrome" : "Browser";
  const os = /Mac OS X|Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${name} on ${os}` : name;
}

extWss.on("connection", (ws, req) => {
  let conn = null;
  const send = (m) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
  // The key arrives in the first message: extension WebSockets can't set headers, and URLs end up in logs.
  const helloTimer = setTimeout(() => ws.close(4001, "hello required"), 10_000);
  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!conn) {
      if (msg?.type !== "hello") return;
      clearTimeout(helloTimer);
      const user = extensionFeatureOn() ? extensionKeyUser(msg.key) : null;
      if (!user) { send({ type: "denied", message: "This pairing code isn't valid anymore. Get a new one from the Browser view." }); ws.close(4003, "denied"); return; }
      const label = browserLabel(String(req?.headers?.["user-agent"] || ""));
      try { getDb().prepare("UPDATE api_keys SET name = ? WHERE id = ?").run(`My Chrome: ${label}`, user.keyId); } catch { /* cosmetic */ }
      conn = new ExtensionConnection({ userId: user.id, email: user.email, send, keyId: user.keyId, label, closeSocket: () => ws.close(4004, "disconnected") });
      console.log(`[browser] ${user.email} connected My Chrome`);
      send({ type: "welcome", email: user.email });
      return;
    }
    if (msg?.type === "ping") { send({ type: "pong" }); return; }
    conn.handle(msg);
  });
  ws.on("close", () => { clearTimeout(helloTimer); conn?.close(); });
});

// Per-boot value the GitHub and connection proxy routes check, so the header means something only when this server set it.
const LOOPBACK_STAMP = randomBytes(24).toString("hex");
process.env.STRANGER_AGENTS_LOOPBACK_STAMP = LOOPBACK_STAMP;

app.prepare().then(() => {
  const server = createServer((req, res) => {
    // The GitHub and connection proxies answer only session panes on this machine: direct loopback, no proxy headers, a loopback Host.
    if (req.url?.startsWith("/api/github-proxy/") || req.url?.startsWith("/api/connection-proxy/")) {
      const ra = req.socket.remoteAddress || "";
      const host = String(req.headers.host || "").replace(/:\d+$/, "");
      const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ra)
        && ["127.0.0.1", "localhost", "[::1]"].includes(host)
        && !req.headers["x-forwarded-for"] && !req.headers["x-real-ip"] && !req.headers["cf-connecting-ip"] && !req.headers.forwarded;
      req.headers["x-agents-loopback"] = loopback ? LOOPBACK_STAMP : "0";
    } else {
      delete req.headers["x-agents-loopback"];
    }
    return handle(req, res);
  });

  server.on("upgrade", async (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === "/api/browser") {
      try {
        const user = browserFeatureOn() ? await authorizeUser(req) : null;
        if (!user) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        const profile = url.searchParams.get("profile") || "default";
        const remote = url.searchParams.get("remote") || null;
        browserWss.handleUpgrade(req, socket, head, (ws) => {
          browserWss.emit("connection", ws, req, { user, profile, remote });
        });
      } catch (err) {
        console.error(`[browser] upgrade error: ${err.message}`);
        socket.destroy();
      }
      return;
    }
    if (url.pathname === "/api/browser-ext") {
      // Comes from a chrome-extension:// origin; the pairing key in the first message is the auth.
      if (!extensionFeatureOn()) { socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); socket.destroy(); return; }
      extWss.handleUpgrade(req, socket, head, (ws) => extWss.emit("connection", ws, req));
      return;
    }
    if (url.pathname !== "/api/pty") {
      socket.destroy();
      return;
    }
    try {
      const user = await authorizeUpgrade(req);
      if (!user) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      const workspace = getReadyWorkspace(url.searchParams.get("workspaceId"));
      if (!workspace || onOtherHerdrServer(workspace)) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req, { user, workspace });
      });
    } catch (err) {
      console.error(`[pty] upgrade error: ${err.message}`);
      socket.destroy();
    }
  });

  server.listen(port, hostname, () => {
    console.log(`> Stranger Agents custom server on http://${hostname}:${port} (pty + browser + next)`);
  });

  // The scheduler registers its own SIGTERM handler, which disables Node's
  // default exit-on-signal, so the process must close itself down or systemd
  // waits out TimeoutStopSec and SIGKILLs it.
  const SHUTDOWN_GRACE_MS = 10000;
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, shutting down`);
    const hardExit = setTimeout(() => {
      console.error(`[server] shutdown exceeded ${SHUTDOWN_GRACE_MS}ms, exiting`);
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    hardExit.unref();
    const wsServers = [wss, browserWss, extWss];
    for (const wsServer of wsServers) {
      for (const client of wsServer.clients) {
        try { client.close(1001, "server shutting down"); } catch { /* already closed */ }
      }
      wsServer.close();
    }
    for (const term of terminals) {
      try { term.kill(); } catch { /* already dead */ }
    }
    terminals.clear();
    server.closeIdleConnections?.();
    server.close(() => {
      Promise.resolve(app.close?.()).catch(() => {}).finally(() => {
        try { db?.close(); } catch { /* ignore */ }
        process.exit(0);
      });
    });
    // Let in-flight requests and WebSocket close handshakes finish before draining streams.
    setTimeout(() => {
      for (const wsServer of wsServers) {
        for (const client of wsServer.clients) {
          try { client.terminate(); } catch { /* already closed */ }
        }
      }
      server.closeAllConnections?.();
    }, 500).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
});
