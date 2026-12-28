// Personal connections: plugin secret forms with a `test` check and `session` access
// (lib/plugin-secret-forms.ts, lib/sessions/connection-proxy.ts), the loopback proxy route
// (app/api/connection-proxy/[key]/[...path]/route.ts), and the WordPress plugin's rules.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "connection-proxy-"));
process.env.DATA_DIR = tmp;
process.env.STRANGER_AGENTS_FEATURES = "sessions,sessions.connections";
process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
process.env.PORT = "3999";
process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
const STAMP = "s".repeat(48);
process.env.STRANGER_AGENTS_LOOPBACK_STAMP = STAMP;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const conn = await import("../lib/sessions/connection-proxy" + ".ts");
const forms = await import("../lib/plugin-secret-forms" + ".ts");
const wp = await import("../plugins/wordpress/index" + ".ts");
const { addFilter } = await import("../lib/plugins/hooks" + ".ts");
const { getDb, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const { setUserPluginSecret, deleteUserPluginSecret } = await import("../lib/secrets" + ".ts");
const proxyRoute = await import("../app/api/connection-proxy/[key]/[...path]/route" + ".ts");
const listRoute = await import("../app/api/manage/plugin-secrets/route" + ".ts");
const saveRoute = await import("../app/api/manage/plugin-secrets/[plugin]/route" + ".ts");
const testRoute = await import("../app/api/manage/plugin-secrets/[plugin]/test/route" + ".ts");

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; rmSync(tmp, { recursive: true, force: true }); });

const db = getDb();
for (const [id, email] of [[1, "acme@example.com"], [2, "botley@example.com"]] as const) {
  db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'member')").run(id, email, email.split("@")[0]);
  insertApiKey({ id: `k${id}`, userId: id, name: "t", keyHash: hashApiKey(`fg_key${id}`), keyPrefix: "fg_key" });
}

const PASSWORD = "abcd EFGH ijkl MNOP qrst UVWX";
const VALUES = { username: "acme", applicationPassword: PASSWORD };
const BASIC = `Basic ${Buffer.from("acme:abcdEFGHijklMNOPqrstUVWX").toString("base64")}`;

type Seen = { url: string; method: string; auth: string | null; body: string | null; contentType: string | null };
let seen: Seen[] = [];
/** A fake WordPress: post 5 is published, post 7 a draft; users/me answers for the right password only. */
const fakeWp = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const h = new Headers(init?.headers);
  const body = init?.body ? Buffer.from(init.body as Uint8Array).toString("utf8") : null;
  seen.push({ url, method: init?.method ?? "GET", auth: h.get("authorization"), body, contentType: h.get("content-type") });
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "x-wp-total": "2", "set-cookie": "wp=1", "www-authenticate": "Basic" } });
  if (h.get("authorization") !== BASIC) return json({ code: "incorrect_password" }, 401);
  const path = new URL(url).pathname;
  if (path.endsWith("/wp/v2/users/me")) return json({ id: 12, name: "Acme Writer", username: "acme", roles: ["author"] });
  if (path.endsWith("/wp/v2/posts/5")) return json({ id: 5, status: "publish" });
  if (path.endsWith("/wp/v2/posts/7")) return json({ id: 7, status: "draft" });
  return json([{ id: 7 }]);
}) as typeof fetch;

const site = wp.loadWordPressSites({ sites: [{ id: "blog", label: "Example blog", url: "https://www.example.com/" }] })[0];
const form = wp.wordPressForm(site);
addFilter("settings:userSecrets", (list: unknown[]) => [...list, form]);
const PLUGIN = "wordpress-blog";

const proxy = (key: string, rest: string, init: { method?: string; body?: string; contentType?: string; loopback?: boolean; search?: string } = {}) => {
  const path = [PLUGIN, ...rest.split("/")];
  const request = new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/${PLUGIN}/${rest}${init.search ?? ""}`, {
    method: init.method ?? "GET",
    headers: { "x-agents-loopback": init.loopback === false ? "1" : STAMP, ...(init.contentType ? { "content-type": init.contentType } : {}) },
    body: init.body,
  });
  const handler = (proxyRoute as Record<string, (r: Request, c: { params: Promise<{ key: string; path: string[] }> }) => Promise<Response>>)[request.method];
  return handler(request, { params: Promise.resolve({ key, path }) });
};
const api = (uid: number, url: string, method = "GET", body?: unknown) => new Request(`http://x${url}`, {
  method,
  headers: { authorization: `Bearer fg_key${uid}`, "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
const params = (plugin: string) => ({ params: Promise.resolve({ plugin }) });

beforeEach(() => {
  seen = [];
  globalThis.fetch = fakeWp;
  db.prepare("DELETE FROM session_connection_keys").run();
  db.prepare("DELETE FROM connection_proxy_log").run();
  db.prepare("DELETE FROM user_plugin_secrets").run();
});

test("site config: ids, https (or a local host), REST bases; bad entries skipped", (t) => {
  t.mock.method(console, "warn", () => {});
  assert.deepEqual(site, { id: "blog", label: "Example blog", url: "https://www.example.com", postTypes: ["posts", "pages"], taxonomies: ["categories", "tags"], updatePublished: false, metaAllowlist: [] });
  const sites = wp.loadWordPressSites({ sites: [
    { id: "dev", label: "Local", url: "http://wp.localhost", postTypes: ["posts", "docs"] },
    { id: "plain", label: "Plain http", url: "http://example.com" },
    { id: "Bad Id", label: "x", url: "https://example.com" },
    { id: "types", label: "x", url: "https://example.com", postTypes: ["../users"] },
    { id: "dev", label: "Duplicate", url: "https://example.com" },
  ] });
  assert.deepEqual(sites.map((s: { id: string; postTypes: string[] }) => [s.id, s.postTypes.join(",")]), [["dev", "posts,docs"]]);
  assert.deepEqual(wp.loadWordPressSites({}), []);
});

test("forms: the browser sees fields, testable and the env name, never the hooks", () => {
  const [pub] = forms.normalizeUserSecretForms([form]).map(forms.publicUserSecretForm);
  assert.equal(pub.plugin, PLUGIN);
  assert.equal(pub.testable, true);
  assert.equal(pub.sessionEnv, "AGENTS_WORDPRESS_BLOG_API");
  assert.deepEqual(pub.fields, [{ key: "username", label: "WordPress username", secret: false }, { key: "applicationPassword", label: "Application password" }]);
  assert.ok(!("test" in pub) && !("session" in pub));
  assert.ok(!/function|=>/.test(JSON.stringify(pub)));
});

test("save checks the credentials with the site first; test answers who it signed in as; nothing echoes the password", async () => {
  const bad = await saveRoute.PUT(api(1, `/api/manage/plugin-secrets/${PLUGIN}`, "PUT", { ...VALUES, applicationPassword: "wrong" }), params(PLUGIN));
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /didn't accept that username and application password/);
  assert.equal(count("SELECT COUNT(*) AS n FROM user_plugin_secrets"), 0, "rejected values aren't saved");

  const ok = await saveRoute.PUT(api(1, `/api/manage/plugin-secrets/${PLUGIN}`, "PUT", VALUES), params(PLUGIN));
  const saved = await ok.json();
  assert.equal(ok.status, 200);
  assert.equal(saved.configured, true);
  assert.equal(saved.account, "Acme Writer (acme), author");
  assert.equal(seen[seen.length - 1].url, "https://www.example.com/wp-json/wp/v2/users/me?context=edit&_fields=id,name,username,roles");
  const raw = db.prepare("SELECT ciphertext FROM user_plugin_secrets WHERE user_id = 1").get() as { ciphertext: string };
  assert.ok(!raw.ciphertext.includes("abcd") && !Buffer.from(raw.ciphertext, "base64").toString("latin1").includes("abcd"), "encrypted at rest");

  const tested = await (await testRoute.POST(api(1, `/api/manage/plugin-secrets/${PLUGIN}/test`, "POST"), params(PLUGIN))).json();
  assert.deepEqual(tested, { ok: true, account: "Acme Writer (acme), author" });
  const other = await (await testRoute.POST(api(2, `/api/manage/plugin-secrets/${PLUGIN}/test`, "POST"), params(PLUGIN))).json();
  assert.deepEqual(other, { ok: false, error: "Nothing saved yet" }, "a person only tests their own");

  const listed = await (await listRoute.GET(api(1, "/api/manage/plugin-secrets"))).text();
  for (const body of [listed, JSON.stringify(saved), JSON.stringify(tested)]) assert.ok(!body.includes("EFGH") && !body.includes("abcd"), "never returned");

  const gone = await saveRoute.DELETE(api(1, `/api/manage/plugin-secrets/${PLUGIN}`, "DELETE"), params(PLUGIN));
  assert.equal((await gone.json()).configured, false);
  assert.deepEqual(await (await testRoute.POST(api(1, `/api/manage/plugin-secrets/${PLUGIN}/test`, "POST"), params(PLUGIN))).json(), { ok: false, error: "Nothing saved yet" });
});

test("pane env: a proxy URL per connection, only for browser-started panes on isolated local servers", () => {
  const env = conn.connectionProxyEnv("t1", 1, { local: true, isolated: true, interactive: true });
  assert.deepEqual(Object.keys(env), ["AGENTS_WORDPRESS_BLOG_API"]);
  assert.match(env.AGENTS_WORDPRESS_BLOG_API, /^http:\/\/127\.0\.0\.1:3999\/api\/connection-proxy\/[A-Za-z0-9_-]{32}\/wordpress-blog$/);
  const key = env.AGENTS_WORDPRESS_BLOG_API.split("/")[5];
  assert.deepEqual(conn.resolveConnectionKey(key), { threadId: "t1", userId: 1, expired: false });
  for (const opts of [
    { local: false, isolated: true, interactive: true },
    { local: true, isolated: false, interactive: true },
    { local: true, isolated: true, interactive: false },
    { local: true, isolated: true, interactive: true, enabled: () => false },
    { local: true, isolated: true, interactive: true, forms: [] },
  ]) assert.deepEqual(conn.connectionProxyEnv("t2", 1, opts), {});
  assert.equal(count("SELECT COUNT(*) AS n FROM session_connection_keys WHERE thread_id = 't2'"), 0, "no key without env");

  const stale = conn.issueConnectionKey("t3", 1);
  assert.deepEqual(conn.connectionProxyEnv("t3", 1, { local: true, isolated: true, interactive: false }), {});
  assert.equal(conn.resolveConnectionKey(stale), null, "a start without connections drops the chat's old key");

  const next = conn.issueConnectionKey("t1", 1);
  assert.equal(conn.resolveConnectionKey(key), null, "a new pane's key replaces the old one");
  conn.moveConnectionKey("t1", "t9");
  assert.deepEqual(conn.resolveConnectionKey(next), { threadId: "t9", userId: 1, expired: false });
  conn.forgetConnectionKey("t9");
  assert.equal(conn.resolveConnectionKey(next), null);
});

test("proxy: loopback and a live key only; the owner's own credentials, added server side", async () => {
  setUserPluginSecret(1, PLUGIN, "credentials", VALUES);
  const key = conn.issueConnectionKey("t1", 1);
  assert.equal((await proxy(key, "wp/v2/posts", { loopback: false })).status, 404);
  assert.equal((await proxy("nope", "wp/v2/posts")).status, 404);

  const res = await proxy(key, "wp/v2/posts", { search: "?status=draft&per_page=5" });
  assert.equal(res.status, 200);
  assert.equal(seen[0].url, "https://www.example.com/wp-json/wp/v2/posts?status=draft&per_page=5");
  assert.equal(seen[0].auth, BASIC);
  assert.equal(res.headers.get("x-wp-total"), "2");
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(res.headers.get("www-authenticate"), null);
  assert.deepEqual(db.prepare("SELECT user_id, thread_id, plugin, method, target, status FROM connection_proxy_log").all(),
    [{ user_id: 1, thread_id: "t1", plugin: PLUGIN, method: "GET", target: "wp/v2/posts", status: 200 }], "method and path only");

  const theirs = conn.issueConnectionKey("t2", 2);
  const refused = await proxy(theirs, "wp/v2/posts");
  assert.equal(refused.status, 403, "another person's pane never borrows these credentials");
  assert.match(await refused.text(), /isn't connected for the person who started this session/);

  deleteUserPluginSecret(1, PLUGIN, "credentials");
  assert.equal((await proxy(key, "wp/v2/posts")).status, 403, "disconnecting takes effect on the next call");
});

test("proxy: drafts only, and nothing that reroutes, deletes, or touches published posts", async () => {
  setUserPluginSecret(1, PLUGIN, "credentials", VALUES);
  const key = conn.issueConnectionKey("t1", 1);
  const json = "application/json";
  const refusals: Array<[string, Parameters<typeof proxy>[2], RegExp]> = [
    ["wp/v2/posts", { method: "POST", contentType: json, body: JSON.stringify({ title: "x", status: "publish" }) }, /only save drafts/],
    ["wp/v2/posts", { method: "POST", contentType: json, body: JSON.stringify({ title: "x", status: "future" }) }, /only save drafts/],
    ["wp/v2/posts", { method: "POST", contentType: json, body: JSON.stringify({ title: "x", author: 1 }) }, /User 1 has no published posts/],
    ["wp/v2/posts/7", { method: "POST", contentType: json, body: JSON.stringify({ id: 5, title: "x" }) }, /Leave `id` out/],
    ["wp/v2/posts/5", { method: "POST", contentType: json, body: JSON.stringify({ title: "x" }) }, /is published; sessions can only change drafts/],
    ["wp/v2/posts/5", { method: "PUT", contentType: json, body: JSON.stringify({ status: "draft" }) }, /can't change a post's status/],
    ["wp/v2/posts", { method: "POST", contentType: "application/x-www-form-urlencoded", body: "title=x&rest_route=/wp/v2/users" }, /as JSON/],
    ["wp/v2/posts", { method: "POST", contentType: json, body: "{}", search: "?status=publish" }, /can't carry a query string/],
    ["wp/v2/posts/7", { method: "DELETE" }, /can't delete/],
    ["wp/v2/posts", { search: "?rest_route=/wp/v2/users" }, /query parameter isn't allowed/],
    ["wp/v2/posts", { search: "?_method=DELETE" }, /query parameter isn't allowed/],
    // PHP decodes query keys before WordPress reads them, so encoded spellings must be caught too.
    ["wp/v2/posts", { search: "?%5Fmethod=DELETE" }, /query parameter isn't allowed/],
    ["wp/v2/posts", { search: "?rest%5Froute=/wp/v2/users" }, /query parameter isn't allowed/],
    ["wp/v2/posts", { search: "?REST_ROUTE=/wp/v2/users" }, /query parameter isn't allowed/],
    ["wp/v2/users", {}, /their own WordPress user/],
    ["wp/v2/settings", {}, /isn't open to sessions/],
    ["wp/v2/plugins", { method: "POST", contentType: json, body: "{}" }, /only draft posts, pages/],
    ["wp/v2/media", { method: "POST", contentType: "multipart/form-data; boundary=x", body: "--x--" }, /multipart isn't accepted/],
    ["wp/v2/media/3", { method: "POST", contentType: "image/png", body: "png" }, /replacing the file isn't allowed/],
    ["batch/v1", { method: "POST", contentType: json, body: "{}" }, /core WordPress REST API/],
    ["wp/v2/posts/%35", {}, /path isn't allowed/],
    ["wp/v2/../v2/users", {}, /path isn't allowed/],
  ];
  for (const [path, init, why] of refusals) {
    seen = [];
    const res = await proxy(key, path, init);
    assert.equal(res.status, 403, `${init?.method ?? "GET"} ${path}${init?.search ?? ""}`);
    assert.match(await res.text(), why, path);
    assert.ok(seen.every((s) => s.method === "GET" && /\/wp\/v2\/(posts\/\d+\?context=edit&_fields=status|users\?include=\d+&has_published_posts=true&_fields=id)$/.test(s.url)), `${path}: only the status and author checks reached the site`);
  }

  seen = [];
  const created = await proxy(key, "wp/v2/posts", { method: "POST", contentType: json, body: JSON.stringify({ title: "Hello", status: "draft" }) });
  assert.equal(created.status, 200);
  assert.deepEqual(seen.map((s) => [s.method, s.url, s.body, s.contentType]), [["POST", "https://www.example.com/wp-json/wp/v2/posts", '{"title":"Hello","status":"draft"}', json]]);

  seen = [];
  const updated = await proxy(key, "wp/v2/posts/7", { method: "POST", contentType: json, body: JSON.stringify({ title: "Better" }) });
  assert.equal(updated.status, 200);
  assert.deepEqual(seen.map((s) => `${s.method} ${new URL(s.url).pathname}`), ["GET /wp-json/wp/v2/posts/7", "POST /wp-json/wp/v2/posts/7"], "a draft's status is checked first");

  seen = [];
  assert.equal((await proxy(key, "wp/v2/media", { method: "POST", contentType: "image/png", body: "png-bytes" })).status, 200);
  assert.equal(seen[0].body, "png-bytes");
  assert.equal((await proxy(key, "wp/v2/users/me")).status, 200);
});

test("proxy: a redirect from the site is not followed or passed on", async () => {
  setUserPluginSecret(1, PLUGIN, "credentials", VALUES);
  const key = conn.issueConnectionKey("t1", 1);
  globalThis.fetch = (async () => new Response(null, { status: 301, headers: { location: "https://elsewhere.example.net/" } })) as typeof fetch;
  const res = await proxy(key, "wp/v2/users/me");
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("location"), null);
  assert.match(await res.text(), /redirect/);
});

test("proxy: off with the flag", async () => {
  setUserPluginSecret(1, PLUGIN, "credentials", VALUES);
  const key = conn.issueConnectionKey("t1", 1);
  const saved = process.env.STRANGER_AGENTS_FEATURES;
  process.env.STRANGER_AGENTS_FEATURES = "sessions";
  try {
    assert.equal((await proxy(key, "wp/v2/posts")).status, 404);
  } finally {
    process.env.STRANGER_AGENTS_FEATURES = saved;
  }
});

test("upstream URLs: plain paths only, never leaving the configured root", () => {
  const root = "https://www.example.com/wp-json";
  assert.equal(conn.connectionUpstreamUrl(root, "wp/v2/posts", "?a=1"), "https://www.example.com/wp-json/wp/v2/posts?a=1");
  for (const p of ["", "wp//v2", "wp/./v2", "wp/../x", "wp/%2e%2e/x", "wp\\v2"]) assert.equal(conn.connectionUpstreamUrl(root, p, ""), null, p);
});

test("sessions caller: API keys are never interactive, a signed-in browser is", async () => {
  const { requireSessionsUser } = await import("../lib/sessions/guard" + ".ts");
  const { createSessionToken } = await import("../lib/auth" + ".ts");
  const byKey = await requireSessionsUser(api(1, "/api/sessions"));
  assert.ok(!(byKey instanceof Response), "authenticated");
  assert.equal(byKey.interactive, false);
  const token = await createSessionToken(1, "acme@example.com", "member", "member", []);
  const byBrowser = await requireSessionsUser(new Request("http://x/api/sessions", { headers: { authorization: `Bearer ${token}` } }));
  assert.ok(!(byBrowser instanceof Response), "authenticated");
  assert.equal(byBrowser.interactive, true);
});

test("one connection, several services: the first segment picks the API; async headers; a check can gate a service on granted scopes", async () => {
  // Synthetic stand-in for an OAuth login whose saved value lists the scopes it was granted.
  const checked: unknown[] = [];
  const results: Array<[unknown, string, number]> = [];
  const suite = {
    plugin: "acme-suite",
    label: "Acme Suite",
    fields: [{ key: "refreshToken", label: "Refresh token" }],
    session: {
      upstream: { docs: "https://docs.acme.test/v1", video: "https://api.acme.test/video/v3" },
      headers: async (v: Record<string, string>) => ({ authorization: `Bearer access-for-${v.refreshToken.length}` }),
      check: (req: { service?: string; values: Record<string, string> }) => {
        checked.push(req);
        return req.service === "video" && !req.values.scopes.split(" ").includes("video") ? "Reconnect Acme Suite with video access." : null;
      },
      onResult: (req: { path: string }, status: number) => { results.push([req, req.path, status]); },
    },
  };
  addFilter("settings:userSecrets", (list: unknown[]) => [...list, suite]);
  assert.equal(conn.sessionConnectionForms().find((f: { plugin: string }) => f.plugin === "acme-suite")?.plugin, "acme-suite", "a map upstream is accepted");
  assert.equal(forms.normalizeUserSecretForms([{ ...suite, session: { ...suite.session, upstream: { "Bad Name": "https://x.test" } } }])[0].session, undefined);
  assert.deepEqual(conn.pickUpstream(suite.session.upstream, "docs/documents/1"), { base: "https://docs.acme.test/v1", path: "documents/1", service: "docs" });
  assert.equal(conn.pickUpstream(suite.session.upstream, "mail/x"), null);
  assert.equal(conn.pickUpstream(suite.session.upstream, "__proto__/x"), null);

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization"), body: null, contentType: null });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  setUserPluginSecret(1, "acme-suite", "credentials", { refreshToken: "rt-123", scopes: "docs" });
  const key = conn.issueConnectionKey("t1", 1);
  const call = (rest: string) => {
    const request = new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/acme-suite/${rest}`, { headers: { "x-agents-loopback": STAMP } });
    return proxyRoute.GET(request, { params: Promise.resolve({ key, path: ["acme-suite", ...rest.split("/")] }) });
  };
  assert.equal((await call("docs/documents/1")).status, 200);
  assert.deepEqual([seen[0].url, seen[0].auth], ["https://docs.acme.test/v1/documents/1", "Bearer access-for-6"]);
  assert.equal(results.length, 1, "onResult runs once the service answered");
  assert.equal(results[0][0], checked[0], "with the same request object check approved");
  assert.deepEqual(results[0].slice(1), ["documents/1", 200]);
  const gated = await call("video/videos");
  assert.equal(gated.status, 403);
  assert.match(await gated.text(), /with video access/);
  assert.equal((await call("mail/inbox")).status, 403, "unknown service");
  assert.equal(results.length, 1, "refused requests never reach onResult");
  setUserPluginSecret(1, "acme-suite", "credentials", { refreshToken: "rt-123", scopes: "docs video" });
  assert.equal((await call("video/videos")).status, 200, "same saved connection, more scopes granted");
  assert.equal(seen[seen.length - 1].url, "https://api.acme.test/video/v3/videos");
});

test("pane keys: refused past their max age, and swept at startup when stale or their session is gone", async () => {
  setUserPluginSecret(1, PLUGIN, "credentials", VALUES);
  const { createThread } = await import("../lib/db" + ".ts");
  const open = createThread({ userId: 1, title: "open" }).id;
  const closed = createThread({ userId: 1, title: "closed" }).id;
  const addSession = db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, closed_at) VALUES (?, 'p1', 'claude', '/tmp', ?)");
  addSession.run(open, null);
  addSession.run(closed, "2026-01-01 00:00:00");
  const live = conn.issueConnectionKey(open, 1);
  const old = conn.issueConnectionKey("t-old", 1);
  const orphan = conn.issueConnectionKey(closed, 1);
  const none = conn.issueConnectionKey("t-none", 1);
  db.prepare("UPDATE session_connection_keys SET created_at = datetime('now', ?) WHERE thread_id = 't-old'").run(`-${conn.MAX_KEY_AGE_HOURS * 60 + 1} minutes`);

  assert.equal(conn.resolveConnectionKey(old)?.expired, true);
  const expired = await proxy(old, "wp/v2/posts");
  assert.equal(expired.status, 403);
  assert.match(await expired.text(), /expired \(24 hours\)/);
  assert.equal(seen.length, 0, "an expired key never reaches the site");
  assert.equal((await proxy(live, "wp/v2/posts")).status, 200);

  assert.equal(conn.sweepConnectionKeys(), 3, "old, closed-session and no-session keys go");
  for (const k of [old, orphan, none]) assert.equal(conn.resolveConnectionKey(k), null);
  assert.equal(conn.resolveConnectionKey(live)?.expired, false, "an open session's fresh key stays");
  db.prepare("DELETE FROM agent_sessions").run();
});

test("upstream timeout applies only until headers arrive so slow streaming downloads complete", async () => {
  const slowPlugin = {
    plugin: "slow-media",
    label: "Slow Media",
    fields: [{ key: "tok", label: "Token" }],
    session: {
      upstream: "https://media.acme.test",
      headers: (v: Record<string, string>) => ({ authorization: `Bearer ${v.tok}` }),
      check: () => null,
      timeoutMs: 40,
    },
  };
  addFilter("settings:userSecrets", (list: unknown[]) => [...list, slowPlugin]);
  setUserPluginSecret(1, "slow-media", "credentials", { tok: "t1" });
  const key = conn.issueConnectionKey("t-slow", 1);

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/hang-headers") {
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("chunk1-"));
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode("chunk2"));
          controller.close();
        }, 80);
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/octet-stream" } });
  }) as typeof fetch;

  const hung = await proxyRoute.GET(
    new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/slow-media/hang-headers`, { headers: { "x-agents-loopback": STAMP } }),
    { params: Promise.resolve({ key, path: ["slow-media", "hang-headers"] }) },
  );
  assert.equal(hung.status, 502);

  const ok = await proxyRoute.GET(
    new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/slow-media/stream`, { headers: { "x-agents-loopback": STAMP } }),
    { params: Promise.resolve({ key, path: ["slow-media", "stream"] }) },
  );
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "chunk1-chunk2");
});

test("forwardResponseHeaders drops upstream content-length when content-encoding is set, and keeps it otherwise", async () => {
  const headerPlugin = {
    plugin: "header-media",
    label: "Header Media",
    fields: [{ key: "tok", label: "Token" }],
    session: {
      upstream: "https://media.acme.test",
      headers: (v: Record<string, string>) => ({ authorization: `Bearer ${v.tok}` }),
      check: () => null,
      forwardResponseHeaders: ["content-length", "etag"],
    },
  };
  addFilter("settings:userSecrets", (list: unknown[]) => [...list, headerPlugin]);
  setUserPluginSecret(1, "header-media", "credentials", { tok: "t1" });
  const key = conn.issueConnectionKey("t-hdr", 1);

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/gzipped") {
      return new Response("decompressed-payload-longer-than-12", {
        status: 200,
        headers: { "content-type": "application/json", "content-encoding": "gzip", "content-length": "12", etag: '"g1"' },
      });
    }
    return new Response("plain-123", {
      status: 200,
      headers: { "content-type": "application/octet-stream", "content-length": "9", etag: '"p1"' },
    });
  }) as typeof fetch;

  const gz = await proxyRoute.GET(
    new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/header-media/gzipped`, { headers: { "x-agents-loopback": STAMP } }),
    { params: Promise.resolve({ key, path: ["header-media", "gzipped"] }) },
  );
  assert.equal(gz.status, 200);
  assert.equal(gz.headers.get("content-length"), null);
  assert.equal(gz.headers.get("etag"), '"g1"');
  assert.equal(await gz.text(), "decompressed-payload-longer-than-12");

  const plain = await proxyRoute.GET(
    new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/header-media/plain`, { headers: { "x-agents-loopback": STAMP } }),
    { params: Promise.resolve({ key, path: ["header-media", "plain"] }) },
  );
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get("content-length"), "9");
  assert.equal(plain.headers.get("etag"), '"p1"');
  assert.equal(await plain.text(), "plain-123");
});
