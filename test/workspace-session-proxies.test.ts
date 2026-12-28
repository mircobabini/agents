// Workspace-scoped session proxies (`sessions:proxies` filter, `workspaces.meta.sessions.proxies`,
// and `/api/connection-proxy/<key>/<id>/<path>`).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prevCwd = process.cwd();
const tmp = mkdtempSync(join(tmpdir(), "workspace-proxies-"));
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [{ id: "claude-team", label: "Claude Code", kind: "claude", models: [], args: [] }],
  servers: {
    support: { socket: join(tmp, "support.sock"), defaultCwd: join(tmp, "support"), runAs: "acme-support", fileHelper: "/bin/true" },
  },
}));
process.env.DATA_DIR = tmp;
process.env.STRANGER_AGENTS_FEATURES = "sessions,sessions.connections";
process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
process.env.PORT = "3998";
process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
const STAMP = "w".repeat(48);
process.env.STRANGER_AGENTS_LOOPBACK_STAMP = STAMP;
register("../scripts/test-ts-loader.mjs", import.meta.url);
process.chdir(tmp);

const conn = await import("../lib/sessions/connection-proxy" + ".ts");
const wsCfg = await import("../lib/sessions/workspace-config" + ".ts");
const { addFilter } = await import("../lib/plugins/hooks" + ".ts");
const { getDb } = await import("../lib/db" + ".ts");
const { setUserPluginSecret } = await import("../lib/secrets" + ".ts");
const proxyRoute = await import("../app/api/connection-proxy/[key]/[...path]/route" + ".ts");
import type { PluginUserSecretForm, PluginWorkspaceProxy } from "../lib/plugins/types";

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  process.chdir(prevCwd);
  rmSync(tmp, { recursive: true, force: true });
});

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'member')").run(1, "alice@acme.example", "Alice");
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'member')").run(2, "bob@acme.example", "Bob");
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'admin')").run(3, "admin@acme.example", "Admin");

function setWorkspaceProxies(id: string, proxies: string[], access: { allUsers?: boolean; users?: number[] } = { allUsers: true }) {
  const meta = JSON.stringify({
    sessions: {
      harnesses: [{ id: "claude-team" }],
      default: "claude-team",
      server: "support",
      ...access,
      proxies,
    },
  });
  db.prepare(`
    INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by)
    VALUES (?, 'Support', 'linked', '/home/acme-support/work', 'botley', 'ready', ?, 1)
    ON CONFLICT(id) DO UPDATE SET meta = excluded.meta
  `).run(id, meta);
}

type SeenCall = { url: string; method: string; auth: string | null; keyHeader: string | null; body: string | null };
let seen: SeenCall[] = [];
const fakeUpstream = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const h = new Headers(init?.headers);
  const body = init?.body ? Buffer.from(init.body as Uint8Array).toString("utf8") : null;
  seen.push({
    url,
    method: init?.method ?? "GET",
    auth: h.get("authorization"),
    keyHeader: h.get("x-service-key"),
    body,
  });
  if (url.includes("/redirect-me")) {
    return new Response(null, { status: 302, headers: { location: "https://evil.example/" } });
  }
  return new Response(JSON.stringify({ ok: true, url, body }), {
    status: 200,
    headers: { "content-type": "application/json", "x-upstream-extra": "allowed" },
  });
}) as typeof fetch;

const personalForm: PluginUserSecretForm = {
  plugin: "personal-only",
  label: "Personal Only",
  fields: [{ key: "token", label: "Token" }],
  session: {
    upstream: "https://personal.example.com",
    headers: (v) => ({ authorization: `Bearer ${v.token}` }),
    check: () => null,
  },
};

const supportTicketProxy: PluginWorkspaceProxy = {
  id: "support-desk",
  label: "Support Desk",
  upstream: "https://desk.example.com/api",
  headers: (ctx) => ({ "x-service-key": "srv_secret", "x-actor": ctx.email }),
  forwardResponseHeaders: ["x-upstream-extra"],
  check: (req) => {
    if (req.path === "blocked") return "Blocked by policy.";
    if (req.path === "obj-error") return { error: "Object error refusal." };
    if (req.method === "POST" && req.path === "notes") {
      const parsed = JSON.parse(req.body?.toString("utf8") || "{}") as Record<string, unknown>;
      parsed.author = req.email;
      return { body: Buffer.from(JSON.stringify(parsed)), search: "?locked=1" };
    }
    return null;
  },
};

const wpBackedProxy: PluginWorkspaceProxy = {
  id: "wp-support",
  label: "Acme Support",
  userSecretPlugin: "wordpress-acme",
  upstream: "https://www.example.com/wp-json",
  headers: (ctx) => ({ authorization: `Basic ${Buffer.from(`${ctx.values?.username}:${ctx.values?.appPass}`).toString("base64")}` }),
  check: (req) => (req.method === "GET" ? null : "Read-only here."),
};

const collidingProxy: PluginWorkspaceProxy = {
  id: "personal-only",
  label: "Colliding",
  upstream: "https://collide.example.com",
  headers: () => ({}),
  check: () => null,
};

const getBodyBugProxy: PluginWorkspaceProxy = {
  id: "buggy-get-body",
  label: "Buggy GET Body",
  upstream: "https://desk.example.com/api",
  headers: () => ({}),
  check: () => ({ body: Buffer.from("invalid-get-body") }),
};

addFilter("settings:userSecrets", (list: unknown[]) => [...list, personalForm]);
addFilter("sessions:proxies", (list: unknown[]) => [...list, supportTicketProxy, wpBackedProxy, collidingProxy, getBodyBugProxy]);

const callProxy = (key: string, proxyId: string, rest: string, init: { method?: string; body?: string; contentType?: string; search?: string } = {}) => {
  const path = [proxyId, ...rest.split("/")];
  const request = new Request(`http://127.0.0.1:3998/api/connection-proxy/${key}/${proxyId}/${rest}${init.search ?? ""}`, {
    method: init.method ?? "GET",
    headers: { "x-agents-loopback": STAMP, ...(init.contentType ? { "content-type": init.contentType } : {}) },
    body: init.body,
  });
  const handler = (proxyRoute as Record<string, (r: Request, c: { params: Promise<{ key: string; path: string[] }> }) => Promise<Response>>)[request.method];
  return handler(request, { params: Promise.resolve({ key, path }) });
};

beforeEach(() => {
  seen = [];
  globalThis.fetch = fakeUpstream;
  db.prepare("DELETE FROM session_connection_keys").run();
  db.prepare("DELETE FROM connection_proxy_log").run();
  db.prepare("DELETE FROM user_plugin_secrets").run();
  db.prepare("DELETE FROM workspaces").run();
});

test("workspace-config: normalizes proxies, rejects invalid ids, and strips from publicSessionsConfig", () => {
  const catalog = [{ id: "claude-team", label: "Claude", kind: "claude", default: "m1", models: [{ id: "m1", label: "M1" }] }];
  const cfg = wsCfg.normalizeSessionsConfig(
    { harnesses: [{ id: "claude-team" }], server: "support", proxies: ["support-desk", "support-desk", "wp-support"] },
    catalog,
    ["support"],
    [1, 2],
    ["support"],
  );
  assert.deepEqual(cfg.proxies, ["support-desk", "wp-support"]);
  assert.throws(() => wsCfg.normalizeSessionsConfig({ harnesses: [{ id: "claude-team" }], proxies: ["Bad_Id"] }, catalog));

  const pub = wsCfg.publicSessionsConfig({ ...cfg, users: [1, 2] });
  assert.equal("users" in pub, false);
  assert.equal("proxies" in pub, false);

  const readBack = wsCfg.readSessionsConfig({
    kind: "linked",
    root_path: "/home/acme-support/work",
    status: "ready",
    meta: JSON.stringify({ sessions: { harnesses: [{ id: "claude-team" }], proxies: ["support-desk", "INVALID", "support-desk"] } }),
  });
  assert.deepEqual(readBack.proxies, ["support-desk"]);
});

test("connectionProxyEnv: emits only workspace-listed proxies and refuses collisions with personal connections", () => {
  const env = conn.connectionProxyEnv("t-ws", 1, {
    local: true,
    isolated: true,
    interactive: true,
    workspaceId: "acmesupport1",
    workspaceProxies: ["support-desk", "personal-only", "unregistered"],
  });
  assert.match(env.AGENTS_PERSONAL_ONLY_API ?? "", /\/api\/connection-proxy\/[^/]+\/personal-only$/);
  assert.match(env.AGENTS_SUPPORT_DESK_API ?? "", /\/api\/connection-proxy\/[^/]+\/support-desk$/);
  assert.equal(env.AGENTS_WP_SUPPORT_API, undefined);
  assert.equal(env.AGENTS_UNREGISTERED_API, undefined);

  // Personal form wp_support and workspace proxy wp-support collide on AGENTS_WP_SUPPORT_API; personal form wins.
  const collision = conn.connectionProxyEnv("t-env-collision", 1, {
    local: true,
    isolated: true,
    interactive: true,
    workspaceId: "acmesupport1",
    workspaceProxies: ["wp-support"],
    forms: [{
      plugin: "wp_support",
      label: "WP Support Underscore",
      fields: [{ key: "token", label: "Token" }],
      session: {
        upstream: "https://wp-personal.example.com",
        headers: (v) => ({ authorization: `Bearer ${v.token}` }),
        check: () => null,
      },
    }],
    proxies: [wpBackedProxy],
  });
  assert.match(collision.AGENTS_WP_SUPPORT_API ?? "", /\/api\/connection-proxy\/[^/]+\/wp_support$/);

  // Without workspaceId, workspace proxies are never emitted.
  const noWs = conn.connectionProxyEnv("t-no-ws", 1, {
    local: true,
    isolated: true,
    interactive: true,
    workspaceId: null,
    workspaceProxies: ["support-desk"],
    forms: [],
  });
  assert.deepEqual(noWs, {});
});

test("proxy route: enforces workspace allowlist, live revocation, body/search rewrite, userSecretPlugin, and audit log", async () => {
  setWorkspaceProxies("acmesupport1", ["support-desk", "wp-support"]);
  const key = conn.issueConnectionKey("thread-1", 1, "acmesupport1");

  // 1. Allowed GET passes server-side credentials + caller email header.
  const ok = await callProxy(key, "support-desk", "tickets");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("x-upstream-extra"), "allowed");
  assert.equal(seen[0].keyHeader, "srv_secret");

  // 2. POST body + search rewrite locks caller email.
  const posted = await callProxy(key, "support-desk", "notes", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ text: "Internal note", author: "spoofed@evil.com" }),
  });
  assert.equal(posted.status, 200);
  assert.equal(seen[1].url, "https://desk.example.com/api/notes?locked=1");
  assert.deepEqual(JSON.parse(seen[1].body!), { text: "Internal note", author: "alice@acme.example" });

  // 3. String and { error } refusals return 403 and do not hit upstream.
  const beforeRefusal = seen.length;
  const r1 = await callProxy(key, "support-desk", "blocked");
  assert.equal(r1.status, 403);
  assert.match(await r1.text(), /Blocked by policy/);
  const r2 = await callProxy(key, "support-desk", "obj-error");
  assert.equal(r2.status, 403);
  assert.match(await r2.text(), /Object error refusal/);
  assert.equal(seen.length, beforeRefusal);

  // 4. Redirect from upstream is refused with 502.
  const redir = await callProxy(key, "support-desk", "redirect-me");
  assert.equal(redir.status, 502);

  // 5. userSecretPlugin proxy requires saved secret, then uses it when present.
  const missingSecret = await callProxy(key, "wp-support", "acme-support/v1/tickets");
  assert.equal(missingSecret.status, 403);
  assert.match(await missingSecret.text(), /Settings → General/);

  setUserPluginSecret(1, "wordpress-acme", "credentials", { username: "alice", appPass: "pw123" });
  const withSecret = await callProxy(key, "wp-support", "acme-support/v1/tickets");
  assert.equal(withSecret.status, 200);
  assert.equal(seen.at(-1)?.auth, `Basic ${Buffer.from("alice:pw123").toString("base64")}`);

  // 6. Archived workspace is refused even if proxies are listed.
  db.prepare("UPDATE workspaces SET status = 'archived' WHERE id = 'acmesupport1'").run();
  const archived = await callProxy(key, "support-desk", "tickets");
  assert.equal(archived.status, 403);
  db.prepare("UPDATE workspaces SET status = 'ready' WHERE id = 'acmesupport1'").run();

  // 7. Live proxy revocation: removing proxy from workspace immediately blocks existing key.
  setWorkspaceProxies("acmesupport1", ["wp-support"]);
  const revoked = await callProxy(key, "support-desk", "tickets");
  assert.equal(revoked.status, 403);
  assert.match(await revoked.text(), /isn't enabled for this workspace/);

  // 8. Live membership revocation: removing user from workspace immediately blocks existing key (admins keep access).
  setWorkspaceProxies("acmesupport1", ["support-desk"], { allUsers: false, users: [2] });
  const memberRevoked = await callProxy(key, "support-desk", "tickets");
  assert.equal(memberRevoked.status, 403);
  assert.match(await memberRevoked.text(), /no longer have session access/);
  const adminKey = conn.issueConnectionKey("thread-admin", 3, "acmesupport1");
  const adminOk = await callProxy(adminKey, "support-desk", "tickets");
  assert.equal(adminOk.status, 200);

  // 9. Unbound key cannot call workspace proxy.
  const unboundKey = conn.issueConnectionKey("thread-2", 2, null);
  const unbound = await callProxy(unboundKey, "support-desk", "tickets");
  assert.equal(unbound.status, 403);

  // 10. check() returning a body on GET fails cleanly with 502 instead of throwing in fetch.
  setWorkspaceProxies("acmesupport1", ["support-desk", "buggy-get-body"], { allUsers: true });
  const buggyGet = await callProxy(key, "buggy-get-body", "tickets");
  assert.equal(buggyGet.status, 502);
  assert.match(await buggyGet.text(), /cannot attach a body to GET/);

  // 11. Audit log recorded exact calls and 403/502 refusals for thread-1.
  const rows = db.prepare(
    "SELECT plugin, status FROM connection_proxy_log WHERE thread_id = 'thread-1' ORDER BY id ASC",
  ).all() as Array<{ plugin: string; status: number }>;
  assert.deepEqual(rows, [
    { plugin: "support-desk", status: 200 },
    { plugin: "support-desk", status: 200 },
    { plugin: "support-desk", status: 403 },
    { plugin: "support-desk", status: 403 },
    { plugin: "support-desk", status: 302 },
    { plugin: "wp-support", status: 403 },
    { plugin: "wp-support", status: 200 },
    { plugin: "support-desk", status: 403 },
    { plugin: "support-desk", status: 403 },
    { plugin: "support-desk", status: 403 },
    { plugin: "buggy-get-body", status: 502 },
  ]);
});
