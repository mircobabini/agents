#!/usr/bin/env node
/**
 * run-smoke.mjs — green smoke-test harness for the Stranger Agents Next.js app.
 *
 * Characterization test of CURRENT behavior: boots the app on a throwaway
 * DATA_DIR against an isolated SQLite DB, waits for /api/health, mints an
 * admin API key, then asserts each subsystem still responds. Tears the
 * server down and removes the temp dir on exit (success OR failure).
 *
 * It does NOT touch the real data dir, any systemd service, or any LLM —
 * no real model call is ever made.
 *
 * Usage:
 *   node scripts/smoke/run-smoke.mjs            # next dev (fast, default)
 *   SMOKE_MODE=prod node scripts/smoke/run-smoke.mjs   # next build && next start
 *
 * Env knobs (all optional, sane defaults):
 *   SMOKE_PORT       default 3099  (refuses common staging ports 3017/3018)
 *   SMOKE_MODE       "dev" (default) | "prod"
 *   SMOKE_BOOT_MS    boot timeout for /api/health, default 90000
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";

const APP_DIR = resolve(new URL("../..", import.meta.url).pathname);
// Resolve deps/bins anchored at APP_DIR so the harness works whether deps are
// installed app-local (standalone repo) or hoisted to a workspace root (monorepo).
const appRequire = createRequire(join(APP_DIR, "package.json"));
const nextCli = appRequire.resolve("next/dist/bin/next");

const PORT = Number(process.env.SMOKE_PORT || 3099);
const MODE = (process.env.SMOKE_MODE || "dev").toLowerCase();
const BOOT_MS = Number(process.env.SMOKE_BOOT_MS || 90000);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_EMAIL = "smoke-admin@example.test";

if (PORT === 3017 || PORT === 3018) {
  console.error("[smoke] Refusing to use common staging ports 3017/3018.");
  process.exit(2);
}

// ─── temp data dir ───────────────────────────────────────────────────
const DATA_DIR = mkdtempSync(join(tmpdir(), "agents-smoke-"));
const DB_PATH = join(DATA_DIR, "agents.db");
console.log(`[smoke] DATA_DIR = ${DATA_DIR}`);
console.log(`[smoke] DB_PATH  = ${DB_PATH}`);
console.log(`[smoke] mode=${MODE} port=${PORT}`);

let server = null;
let cleanedUp = false;

function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  if (server && !server.killed) {
    try { process.kill(-server.pid, "SIGKILL"); } catch { /* group may be gone */ }
    try { server.kill("SIGKILL"); } catch { /* already dead */ }
  }
  try {
    if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
    console.log(`[smoke] removed temp dir ${DATA_DIR}`);
  } catch (e) {
    console.error(`[smoke] failed to remove temp dir: ${e.message}`);
  }
}

process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── boot env: enough to run, no real secrets ────────────────────────
function bootEnv() {
  return {
    ...process.env,
    NODE_ENV: MODE === "prod" ? "production" : "development",
    DATA_DIR,
    STRANGER_AGENTS_DB_PATH: DB_PATH,
    AUTH_MODE: "email-only", // local API-key/bearer path is available regardless
    STRANGER_AGENTS_URL: BASE,
    STRANGER_AGENTS_JWT_SECRET: "smoke-test-jwt-secret",
    STRANGER_AGENTS_ADMIN_EMAILS: ADMIN_EMAIL,
    // Point AutoMem at an unreachable port so recall fails gracefully (no network).
    AUTOMEM_ENDPOINT: "http://127.0.0.1:1",
    AUTOMEM_API_KEY: "",
    // No LLM keys on purpose — the harness never triggers a real model call.
    ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: "",
    GOOGLE_AI_API_KEY: "",
    AUTOHUB_BASE_URL: "",
    NEXT_TELEMETRY_DISABLED: "1",
    STRANGER_AGENTS_FEATURES: "artifacts.published_links",
  };
}

async function buildIfNeeded() {
  if (MODE !== "prod") return;
  console.log("[smoke] building (next build)…");
  await new Promise((res, rej) => {
    const b = spawn(process.execPath, [nextCli, "build"], {
      cwd: APP_DIR, env: bootEnv(), stdio: "inherit",
    });
    b.on("exit", (code) => (code === 0 ? res() : rej(new Error(`next build exited ${code}`))));
  });
}

function startServer() {
  const args = MODE === "prod"
    ? ["start", "--port", String(PORT), "--hostname", "127.0.0.1"]
    : ["dev", "--port", String(PORT), "--hostname", "127.0.0.1"];
  console.log(`[smoke] starting: next ${args.join(" ")}`);
  server = spawn(process.execPath, [nextCli, ...args], {
    cwd: APP_DIR,
    env: bootEnv(),
    detached: true, // own process group so we can kill the whole tree
    stdio: ["ignore", "inherit", "inherit"],
  });
  server.on("exit", (code, sig) => {
    if (!cleanedUp) console.error(`[smoke] server exited early (code=${code} sig=${sig})`);
  });
}

// Boot-readiness uses the public, DB-free /api/auth/config route. The
// middleware (proxy.ts) gates /api/health behind auth, so we can't poll it
// before the API key exists — config is the right unauthenticated heartbeat.
async function waitForReady() {
  const deadline = Date.now() + BOOT_MS;
  let lastErr = "";
  while (Date.now() < deadline) {
    if (server && server.exitCode !== null) {
      throw new Error(`server process died during boot (exit ${server.exitCode})`);
    }
    try {
      const res = await fetch(`${BASE}/api/auth/config`);
      if (res.ok) {
        const body = await res.json();
        if (body && typeof body.mode === "string") {
          console.log(`[smoke] server ready (auth mode=${body.mode})`);
          return;
        }
      }
      lastErr = `status ${res.status}`;
    } catch (e) {
      lastErr = e.cause?.code || e.message;
    }
    await sleep(1000);
  }
  throw new Error(`server never came ready within ${BOOT_MS}ms (last: ${lastErr})`);
}

// Force the app to create + migrate the SQLite DB. The schema and all
// idempotent ALTER migrations live in lib/db.ts getDb(); we can't replicate
// them by hand without drift. So we mint a short-lived admin JWT (we hold the
// JWT secret), present it as a Bearer (middleware lets JWTs through), and hit a
// route whose handler calls getDb() — which runs initSchema() on first open.
async function ensureDbInitialized() {
  const { SignJWT } = appRequire("jose");
  const secret = new TextEncoder().encode("smoke-test-jwt-secret");
  const jwt = await new SignJWT({
    userId: 0, email: ADMIN_EMAIL, role: "admin", toolProfile: "admin", capabilities: [], name: "boot",
  }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("10m").sign(secret);

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    // GET /api/published-artifacts handler calls getDb() (listPublishedArtifacts)
    // → creates + migrates agents.db. Chosen because it does NOT import the
    // plugins registry (unlike /api/admin/dashboard), so DB init never depends
    // on optional plugin modules being installed.
    const r = await fetch(`${BASE}/api/published-artifacts`, { headers: { Authorization: `Bearer ${jwt}` } });
    if (r.status === 200 && existsSync(DB_PATH)) {
      console.log("[smoke] DB created + migrated by app");
      return;
    }
    await sleep(500);
  }
  if (!existsSync(DB_PATH)) throw new Error("app never created the DB file");
}

// ─── seed admin user + mint API key into the temp DB ─────────────────
// The DB is created+migrated by the app (ensureDbInitialized). We then insert
// an admin user directly and mint an API key against the same DB file.
function seedAdminUser() {
  const Database = appRequire("better-sqlite3");
  const db = new Database(DB_PATH);
  try {
    db.prepare(
      `INSERT INTO users (email, name, role, tool_profile)
       VALUES (?, 'Smoke Admin', 'admin', 'admin')
       ON CONFLICT(email) DO UPDATE SET role='admin'`,
    ).run(ADMIN_EMAIL);
    const row = db.prepare("SELECT id, role FROM users WHERE email = ?").get(ADMIN_EMAIL);
    console.log(`[smoke] seeded admin user id=${row.id} role=${row.role}`);
  } finally {
    db.close();
  }
}

// Mint directly (mirrors scripts/mint-api-key.mjs) against the same DB file,
// so we avoid a subprocess and keep the raw key in-process.
function mintAdminKey() {
  const Database = appRequire("better-sqlite3");
  const db = new Database(DB_PATH);
  try {
    const user = db.prepare("SELECT id FROM users WHERE email = ?").get(ADMIN_EMAIL);
    if (!user) throw new Error("admin user missing before mint");
    const rawKey = "fg_" + randomBytes(32).toString("hex");
    const keyHash = createHash("sha256").update(rawKey).digest("hex");
    const keyPrefix = rawKey.slice(0, 10);
    const id = "apikey_" + randomBytes(8).toString("hex");
    db.prepare(
      `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, scopes, created_at)
       VALUES (?, ?, 'smoke-test', ?, ?, '["admin"]', datetime('now'))`,
    ).run(id, user.id, keyHash, keyPrefix);
    console.log(`[smoke] minted admin API key prefix=${keyPrefix}`);
    return rawKey;
  } finally {
    db.close();
  }
}

// ─── assertion helpers ───────────────────────────────────────────────
let pass = 0;
const failures = [];
function ok(name, cond, detail = "") {
  if (cond) { pass++; console.log(`  PASS  ${name}${detail ? `  (${detail})` : ""}`); }
  else { failures.push(name); console.error(`  FAIL  ${name}${detail ? `  (${detail})` : ""}`); }
}

async function runAssertions(adminKey) {
  const auth = { Authorization: `Bearer ${adminKey}` };

  // ── health (middleware proxy.ts gates /api/health behind auth) ──
  {
    const r = await fetch(`${BASE}/api/health`, { headers: auth });
    const b = await r.json().catch(() => ({}));
    ok("health: GET /api/health with bearer → 200 {ok:true}", r.status === 200 && b.ok === true, `status=${r.status}`);
  }
  {
    const r = await fetch(`${BASE}/api/health`);
    ok("health: GET /api/health WITHOUT auth → 401 (middleware-gated)", r.status === 401, `status=${r.status}`);
  }

  // ── chat: auth gate ──
  {
    const r = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }] }),
    });
    ok("chat: POST /api/chat WITHOUT auth → 401/403", r.status === 401 || r.status === 403, `status=${r.status}`);
  }
  {
    // WITH auth but empty messages → 4xx validation, NOT a 500, and NO model call.
    const r = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth },
      body: JSON.stringify({ messages: [] }),
    });
    ok("chat: POST /api/chat WITH auth + empty body → 4xx (route wired, no 500)",
       r.status >= 400 && r.status < 500, `status=${r.status}`);
  }

  // ── published-artifacts: list, create, view ──
  {
    const r = await fetch(`${BASE}/api/published-artifacts`, { headers: auth });
    const b = await r.json().catch(() => null);
    ok("published-artifacts: GET list with admin bearer → 200 array", r.status === 200 && Array.isArray(b), `status=${r.status}`);
  }
  let shortCode = null;
  {
    const html = "<!doctype html><html><body><h1>smoke</h1></body></html>";
    const r = await fetch(`${BASE}/api/published-artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth },
      body: JSON.stringify({ title: "Smoke Test", content: html, rootPath: "index.html", visibility: "public" }),
    });
    const b = await r.json().catch(() => null);
    shortCode = b?.shortCode || null;
    ok("published-artifacts: POST tiny public bundle → 201 + shortCode",
       r.status === 201 && !!shortCode, `status=${r.status} code=${shortCode}`);
  }
  if (shortCode) {
    const r = await fetch(`${BASE}/artifacts/${shortCode}`);
    const text = await r.text().catch(() => "");
    ok("artifacts: GET /artifacts/<code> → 200 HTML",
       r.status === 200 && /<h1>smoke<\/h1>/.test(text), `status=${r.status}`);
  } else {
    ok("artifacts: GET /artifacts/<code> → 200 HTML", false, "no shortCode to fetch");
  }
  // published-artifacts auth gate (no bearer)
  {
    const r = await fetch(`${BASE}/api/published-artifacts`);
    ok("published-artifacts: GET list WITHOUT auth → 401/403 (auth-gated)",
       r.status === 401 || r.status === 403, `status=${r.status}`);
  }

  // ── published links: chats show linked bundles (artifacts.published_links) ──
  {
    const threadId = `smoke-links-${Date.now()}`;
    const t = await fetch(`${BASE}/api/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth },
      body: JSON.stringify({ id: threadId, title: "Links smoke", model: "auto" }),
    });
    ok("published-links: POST /api/threads → 2xx", t.status >= 200 && t.status < 300, `status=${t.status}`);
    const listLinks = async () => {
      const r = await fetch(`${BASE}/api/threads/${threadId}/published-links`, { headers: auth });
      const b = await r.json().catch(() => null);
      return { status: r.status, codes: (b?.links || []).map((l) => l.shortCode) };
    };
    const pub = await fetch(`${BASE}/api/published-artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agents-Thread": threadId, ...auth },
      body: JSON.stringify({ title: "Linked smoke", content: "<p>v1</p>", rootPath: "index.html", visibility: "private" }),
    });
    const code = (await pub.json().catch(() => null))?.shortCode;
    let l = await listLinks();
    ok("published-links: publish with X-Agents-Thread links the bundle", l.status === 200 && l.codes.includes(code), `status=${l.status} codes=${l.codes}`);
    const del = await fetch(`${BASE}/api/threads/${threadId}/published-links?code=${code}`, { method: "DELETE", headers: auth });
    l = await listLinks();
    ok("published-links: DELETE unlinks, bundle stays", del.status === 200 && !l.codes.includes(code), `status=${del.status} codes=${l.codes}`);
    const patch = await fetch(`${BASE}/api/published-artifacts/${code}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Agents-Thread": threadId, ...auth },
      body: JSON.stringify({ title: "Linked smoke v2" }),
    });
    l = await listLinks();
    ok("published-links: PATCH from the chat re-links", patch.status === 200 && l.codes.includes(code), `status=${patch.status} codes=${l.codes}`);
    await fetch(`${BASE}/api/threads/${threadId}/published-links?code=${code}`, { method: "DELETE", headers: auth });
    const man = await fetch(`${BASE}/api/threads/${threadId}/published-links`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth },
      body: JSON.stringify({ shortCode: code }),
    });
    l = await listLinks();
    ok("published-links: POST links by hand", man.status === 200 && l.codes.includes(code), `status=${man.status}`);
    const pane = await fetch(`${BASE}/api/published-artifacts/${code}/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agents-Pane": "no-such-pane", ...auth },
      body: "{}",
    });
    ok("published-links: /link with an unknown pane → 404", pane.status === 404, `status=${pane.status}`);
    // Source-thread fallback links on create only; an unlink survives later header-less edits.
    {
      const form = new FormData();
      form.append("title", "Source smoke");
      form.append("rootPath", "index.html");
      form.append("sourceThreadId", threadId);
      form.append("file:index.html", new Blob(["<p>src</p>"]), "index.html");
      const r = await fetch(`${BASE}/api/published-artifacts`, { method: "POST", headers: auth, body: form });
      const srcCode = (await r.json().catch(() => null))?.shortCode;
      l = await listLinks();
      ok("published-links: publish with sourceThreadId links to that chat", r.status === 201 && l.codes.includes(srcCode), `status=${r.status} codes=${l.codes}`);
      await fetch(`${BASE}/api/threads/${threadId}/published-links?code=${srcCode}`, { method: "DELETE", headers: auth });
      const p2 = await fetch(`${BASE}/api/published-artifacts/${srcCode}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...auth },
        body: JSON.stringify({ title: "Source smoke v2" }),
      });
      l = await listLinks();
      ok("published-links: header-less PATCH after unlink does not re-link", p2.status === 200 && !l.codes.includes(srcCode), `status=${p2.status} codes=${l.codes}`);
    }
    const bySource = await fetch(`${BASE}/api/published-artifacts?sourceArtifactId=nope`, { headers: auth });
    const bySourceBody = await bySource.json().catch(() => null);
    ok("published-artifacts: ?sourceArtifactId lookup → 200 []", bySource.status === 200 && Array.isArray(bySourceBody) && bySourceBody.length === 0, `status=${bySource.status}`);
  }

  // ── feeds (stats works on an empty DB; items requires an agent slug) ──
  {
    const r = await fetch(`${BASE}/api/feeds/stats`, { headers: auth });
    const b = await r.json().catch(() => null);
    ok("feeds: GET /api/feeds/stats with admin bearer → 200", r.status === 200 && b && typeof b === "object", `status=${r.status}`);
  }
  {
    const r = await fetch(`${BASE}/api/feeds/stats`);
    ok("feeds: GET /api/feeds/stats WITHOUT auth → 401/403 (auth-gated)",
       r.status === 401 || r.status === 403, `status=${r.status}`);
  }

  // ── dashboard ──
  {
    const r = await fetch(`${BASE}/api/admin/dashboard`, { headers: auth });
    const b = await r.json().catch(() => null);
    const hasKeys = b && b.stats && Array.isArray(b.recentChats) && Array.isArray(b.users) && b.system;
    ok("dashboard: GET /api/admin/dashboard with admin bearer → 200 + expected keys",
       r.status === 200 && hasKeys, `status=${r.status}`);
  }
  {
    const r = await fetch(`${BASE}/api/admin/dashboard`);
    ok("dashboard: GET /api/admin/dashboard WITHOUT auth → 401/403",
       r.status === 401 || r.status === 403, `status=${r.status}`);
  }
}

// ─── main ────────────────────────────────────────────────────────────
(async () => {
  try {
    await buildIfNeeded();
    startServer();
    await waitForReady();
    await ensureDbInitialized();
    seedAdminUser();
    const adminKey = mintAdminKey();
    console.log("\n[smoke] running assertions…\n");
    await runAssertions(adminKey);

    console.log(`\n[smoke] ${pass} passed, ${failures.length} failed`);
    if (failures.length) {
      console.error("[smoke] FAILURES:\n  - " + failures.join("\n  - "));
      process.exitCode = 1;
    } else {
      console.log("[smoke] GREEN — all subsystems responded.");
      process.exitCode = 0;
    }
  } catch (e) {
    console.error(`[smoke] harness error: ${e.stack || e.message}`);
    process.exitCode = 1;
  } finally {
    cleanup();
  }
})();
