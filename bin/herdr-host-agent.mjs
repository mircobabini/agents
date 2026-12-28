#!/usr/bin/env node
/**
 * herdr host agent: lets a Stranger Agents app on another machine run sessions on
 * this machine's herdr server. Run it here as the session user (the one herdr and
 * the harnesses run as). It exposes only:
 *
 *   POST /v1/ping         → { ok, version } (answers at once; the app's liveness check)
 *   POST /v1/health       → { ok, version, herdr: { ok, panes } }
 *   POST /v1/herdr        { args, timeout? } → { exitCode, stdout, stderr, errno? }
 *                         one allowlisted herdr CLI call against the local socket
 *                         (execFile, no shell)
 *   POST /v1/fs/stat      { path } → { size, mtimeMs, ino, isFile, isDirectory }
 *   POST /v1/fs/realpath  { path } → { path }
 *   POST /v1/fs/readdir   { path } → { entries: [{ name, isFile, isDirectory }] }
 *   POST /v1/fs/read      { path, offset, length } → the bytes (≤ 4MB per call)
 *
 * herdr calls run at most 16 at once, file calls at most 8.
 *
 * Every request needs `Authorization: Bearer <key>`. File calls are read-only and
 * confined, by real path (symlinks resolved), to the harness session-log roots.
 * The key is as good as a shell as this user (a herdr pane runs commands), so keep
 * it secret and listen only on a private network. See docs/herdr-remote.md.
 *
 * Config: `--config <file.json>` and/or env. JSON keys (env in parentheses):
 *   host (HERDR_HOST_AGENT_HOST, default 127.0.0.1), port (HERDR_HOST_AGENT_PORT, 7717),
 *   key (HERDR_HOST_AGENT_KEY) or keyFile (HERDR_HOST_AGENT_KEY_FILE),
 *   herdrBin (HERDR_BIN, ~/.local/bin/herdr), socket (HERDR_SOCKET, ~/.config/herdr/herdr.sock),
 *   claudeProjectsDir (CLAUDE_PROJECTS_DIR, ~/.claude/projects),
 *   codexSessionsDir (CODEX_SESSIONS_DIR, ~/.codex/sessions),
 *   piSessionsDir (PI_SESSIONS_DIR, ~/.pi/agent/sessions). Set a dir to "" to turn it off.
 */
import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { constants, readFileSync, realpathSync } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const VERSION = 1;
const BODY_MAX = 64 * 1024;
const READ_MAX = 4 * 1024 * 1024;
const MAX_ARGS = 64;
const ARG_MAX = 16 * 1024;
const HERDR_TIMEOUT_MAX = 90_000;
const MAX_CONCURRENT = 16;
const MAX_FS_CONCURRENT = 8;
const OUTPUT_MAX = 16 * 1024 * 1024;
const MIN_KEY = 24;

// herdr subcommands the web app uses, by command → allowed subcommands.
const HERDR_ALLOW = {
  api: ["snapshot"],
  pane: ["process-info", "read", "send-keys", "send-text", "run", "move", "zoom", "close", "rename"],
  agent: ["prompt", "start"],
  tab: ["create", "rename", "close"],
  workspace: ["create", "rename"],
};
const AGENT_KINDS = new Set(["claude", "codex", "pi", "agy"]);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Config from an optional JSON file, then env, then defaults. */
export function loadConfig({ file = null, env = process.env } = {}) {
  let json = {};
  if (file) json = JSON.parse(readFileSync(file, "utf8"));
  const pick = (k, e, d) => (json[k] !== undefined ? json[k] : env[e] !== undefined ? env[e] : d);
  const home = homedir();
  let key = String(pick("key", "HERDR_HOST_AGENT_KEY", "") || "").trim();
  const keyFile = pick("keyFile", "HERDR_HOST_AGENT_KEY_FILE", "");
  if (!key && keyFile) key = readFileSync(keyFile, "utf8").trim();
  const dir = (k, e, d) => {
    const v = pick(k, e, d);
    return typeof v === "string" && v.trim() ? v.trim() : null;
  };
  return {
    host: String(pick("host", "HERDR_HOST_AGENT_HOST", "127.0.0.1")),
    port: Number(pick("port", "HERDR_HOST_AGENT_PORT", 7717)),
    key: String(key || ""),
    herdrBin: String(pick("herdrBin", "HERDR_BIN", join(home, ".local/bin/herdr"))),
    socket: String(pick("socket", "HERDR_SOCKET", join(home, ".config/herdr/herdr.sock"))),
    roots: [
      dir("claudeProjectsDir", "CLAUDE_PROJECTS_DIR", join(home, ".claude/projects")),
      dir("codexSessionsDir", "CODEX_SESSIONS_DIR", join(home, ".codex/sessions")),
      dir("piSessionsDir", "PI_SESSIONS_DIR", join(home, ".pi/agent/sessions")),
      dir("agySessionsDir", "AGY_SESSIONS_DIR", join(home, ".gemini/antigravity-cli/brain")),
    ].filter(Boolean),
  };
}

const digest = (s) => createHash("sha256").update(String(s)).digest();

/** Bearer check in constant time (both sides hashed to one length first). */
export function keyMatches(header, key) {
  const m = /^Bearer (.+)$/.exec(String(header || ""));
  if (!m || !key) return false;
  return timingSafeEqual(digest(m[1]), digest(key));
}

/** Throws unless `args` is one allowlisted herdr call with plain string arguments. */
export function checkHerdrArgs(args) {
  if (!Array.isArray(args) || args.length < 2 || args.length > MAX_ARGS) throw new HttpError(400, "invalid_args", "args must be a herdr command and subcommand");
  for (const a of args) {
    if (typeof a !== "string" || a.length > ARG_MAX || a.includes("\0")) throw new HttpError(400, "invalid_args", "args must be strings");
  }
  const [cmd, sub] = args;
  if (!Object.prototype.hasOwnProperty.call(HERDR_ALLOW, cmd) || !HERDR_ALLOW[cmd].includes(sub)) {
    throw new HttpError(403, "command_not_allowed", `herdr ${cmd.slice(0, 20)} ${sub.slice(0, 20)} is not allowed`);
  }
  if (cmd === "agent" && sub === "start") {
    // Flags end at "--"; what follows goes to the harness.
    const end = args.indexOf("--");
    const flags = end < 0 ? args : args.slice(0, end);
    const kinds = flags.flatMap((a, i) => (a === "--kind" ? [flags[i + 1]] : a.startsWith("--kind=") ? [a.slice(7)] : []));
    if (kinds.length !== 1 || !AGENT_KINDS.has(kinds[0])) throw new HttpError(403, "command_not_allowed", "agent start needs exactly one --kind: claude, codex, or pi");
  }
}

/** The real path of `p` when it is one of the roots or inside one; 404 when missing, 403 outside. */
async function confine(cfg, p) {
  if (typeof p !== "string" || !isAbsolute(p) || p.includes("\0") || p.length > 4096) throw new HttpError(400, "invalid_path", "path must be absolute");
  let real;
  try { real = await realpath(p); } catch { throw new HttpError(404, "not_found", "no such file"); }
  for (const root of cfg.roots) {
    let r;
    try { r = await realpath(root); } catch { continue; }
    if (real === r || real.startsWith(r + sep)) return real;
  }
  throw new HttpError(403, "outside_roots", "path is outside the session-log roots");
}

function runHerdr(cfg, args, timeout) {
  const env = { ...process.env, HERDR_SOCKET_PATH: cfg.socket };
  for (const k of ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID"]) delete env[k];
  return new Promise((resolve) => {
    execFile(cfg.herdrBin, args, { env, timeout, maxBuffer: OUTPUT_MAX }, (err, stdout, stderr) => {
      if (!err) return resolve({ exitCode: 0, stdout, stderr });
      const errno = typeof err.code === "string" ? err.code : undefined;
      resolve({
        exitCode: typeof err.code === "number" ? err.code : null,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
        error: err.killed ? "herdr timed out" : String(err.message || "herdr failed").slice(0, 500),
        ...(errno ? { errno } : {}),
        ...(err.killed ? { timedOut: true } : {}),
      });
    });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > BODY_MAX) { reject(new HttpError(413, "too_large", "request body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      let body;
      try { body = JSON.parse(text); } catch { return reject(new HttpError(400, "invalid_json", "body must be a JSON object")); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return reject(new HttpError(400, "invalid_json", "body must be a JSON object"));
      resolve(body);
    });
    req.on("error", reject);
  });
}

/** A counting semaphore: a freed slot passes straight to the next waiter, so the limit holds. */
export function limiter(max) {
  let running = 0;
  const waiting = [];
  return async (fn) => {
    if (running < max) running++;
    else await new Promise((r) => waiting.push(r));
    try { return await fn(); } finally {
      const next = waiting.shift();
      if (next) next(); else running--;
    }
  };
}

/** The request handler, for tests and for createServer. */
export function hostAgentHandler(cfg) {
  const key = String(cfg.key || "").trim();
  if (key.length < MIN_KEY) throw new Error(`herdr host agent needs a key of at least ${MIN_KEY} characters`);
  cfg = { ...cfg, key };
  const herdrSlot = limiter(MAX_CONCURRENT);
  const fsSlot = limiter(MAX_FS_CONCURRENT);

  const routes = {
    "/v1/ping": async () => ({ json: { ok: true, version: VERSION } }),
    "/v1/health": () => herdrSlot(async () => {
      const r = await runHerdr(cfg, ["api", "snapshot"], 5000);
      let panes = null;
      try { panes = (JSON.parse(r.stdout.trim().split("\n").pop())?.result?.snapshot?.panes || []).length; } catch { /* not JSON */ }
      return { json: { ok: true, version: VERSION, herdr: { ok: r.exitCode === 0, panes } } };
    }),
    "/v1/herdr": async (body) => {
      checkHerdrArgs(body.args);
      const timeout = Math.max(1000, Math.min(Number(body.timeout) || 10_000, HERDR_TIMEOUT_MAX));
      return herdrSlot(async () => ({ json: await runHerdr(cfg, body.args, timeout) }));
    },
    "/v1/fs/stat": async (body) => {
      const st = await stat(await confine(cfg, body.path));
      return { json: { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, isFile: st.isFile(), isDirectory: st.isDirectory() } };
    },
    "/v1/fs/realpath": async (body) => ({ json: { path: await confine(cfg, body.path) } }),
    "/v1/fs/readdir": async (body) => {
      const dir = await confine(cfg, body.path);
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { throw new HttpError(404, "not_found", "not a readable folder"); }
      return { json: { entries: entries.map((e) => ({ name: e.name, isFile: e.isFile(), isDirectory: e.isDirectory() })) } };
    },
    "/v1/fs/read": async (body) => {
      const file = await confine(cfg, body.path);
      const offset = Number(body.offset);
      const length = Number(body.length);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > READ_MAX) {
        throw new HttpError(400, "invalid_range", `offset and length must be whole numbers, length at most ${READ_MAX}`);
      }
      // Checked before opening (a FIFO's open would block) and again on the open descriptor.
      if (!(await stat(file)).isFile()) throw new HttpError(400, "not_a_file", "not a file");
      const fh = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        if (!(await fh.stat()).isFile()) throw new HttpError(400, "not_a_file", "not a file");
        const buf = Buffer.alloc(length);
        const { bytesRead } = await fh.read(buf, 0, length, offset);
        return { bytes: buf.subarray(0, bytesRead) };
      } finally { await fh.close(); }
    },
  };

  return async (req, res) => {
    const send = (status, json) => {
      const text = JSON.stringify(json);
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(text);
    };
    try {
      if (!keyMatches(req.headers.authorization, cfg.key)) throw new HttpError(401, "unauthorized", "missing or wrong key");
      const path = new URL(req.url || "/", "http://x").pathname;
      const route = Object.prototype.hasOwnProperty.call(routes, path) ? routes[path] : null;
      if (!route) throw new HttpError(404, "no_route", "no such endpoint");
      if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      const body = await readBody(req);
      // File calls get their own, smaller limit so a burst of log reads can't starve herdr calls.
      const out = path.startsWith("/v1/fs/") ? await fsSlot(() => route(body)) : await route(body);
      if (out.bytes) {
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": out.bytes.length, "cache-control": "no-store" });
        res.end(out.bytes);
      } else send(200, out.json);
    } catch (err) {
      if (err instanceof HttpError) send(err.status, { error: { code: err.code, message: err.message } });
      else {
        console.error("[herdr-host-agent]", err);
        send(500, { error: { code: "internal", message: "internal error" } });
      }
    }
  };
}

export function createHostAgent(cfg) {
  const server = createServer(hostAgentHandler(cfg));
  server.requestTimeout = HERDR_TIMEOUT_MAX + 10_000;
  return server;
}

async function main() {
  const i = process.argv.indexOf("--config");
  const cfg = loadConfig({ file: i >= 0 ? process.argv[i + 1] : process.env.HERDR_HOST_AGENT_CONFIG || null });
  const server = createHostAgent(cfg);
  server.listen(cfg.port, cfg.host, () => {
    const a = server.address();
    console.log(`[herdr-host-agent] listening on ${a.address}:${a.port}; herdr socket ${cfg.socket}; log roots: ${cfg.roots.join(", ") || "(none)"}`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

const invoked = (() => { try { return pathToFileURL(realpathSync(process.argv[1] || "")).href; } catch { return null; } })();
if (import.meta.url === invoked) {
  main().catch((err) => {
    console.error(`[herdr-host-agent] ${err.message}`);
    process.exit(1);
  });
}
