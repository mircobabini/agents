// "Connect with Google" (plugins/google, lib/connection-oauth.ts, the plugin-secrets connect and
// callback routes) and the Google Docs session rules, against a fake Google.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "google-connection-"));
process.env.DATA_DIR = tmp;
process.env.STRANGER_AGENTS_FEATURES = "sessions,sessions.connections";
process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
process.env.STRANGER_AGENTS_URL = "https://agents.example.com";
process.env.PORT = "3999";
const STAMP = "s".repeat(48);
process.env.STRANGER_AGENTS_LOOPBACK_STAMP = STAMP;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const google = await import("../plugins/google/index" + ".ts");
const conn = await import("../lib/sessions/connection-proxy" + ".ts");
const { addFilter, applyFilters } = await import("../lib/plugins/hooks" + ".ts");
const { getDb, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const { createSessionToken } = await import("../lib/auth" + ".ts");
const { getUserPluginSecret, setUserPluginSecret } = await import("../lib/secrets" + ".ts");
const connectRoute = await import("../app/api/manage/plugin-secrets/[plugin]/connect/route" + ".ts");
const callbackRoute = await import("../app/api/manage/plugin-secrets/[plugin]/callback/route" + ".ts");
const saveRoute = await import("../app/api/manage/plugin-secrets/[plugin]/route" + ".ts");
const testRoute = await import("../app/api/manage/plugin-secrets/[plugin]/test/route" + ".ts");
const listRoute = await import("../app/api/manage/plugin-secrets/route" + ".ts");
const proxyRoute = await import("../app/api/connection-proxy/[key]/[...path]/route" + ".ts");

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; rmSync(tmp, { recursive: true, force: true }); });

const db = getDb();
for (const [id, email] of [[1, "pat@acme.test"], [2, "sam@acme.test"]] as const) {
  db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'member')").run(id, email, email.split("@")[0]);
  insertApiKey({ id: `k${id}`, userId: id, name: "t", keyHash: hashApiKey(`fg_key${id}`), keyPrefix: "fg_key" });
}
const jwt = { 1: await createSessionToken(1, "pat@acme.test", "member", "member", []), 2: await createSessionToken(2, "sam@acme.test", "member", "member", []) };

const DOCS = "https://www.googleapis.com/auth/documents";
const DOC_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-ab";
const FAKE = "http://127.0.0.1:9";

// ── A fake Google ──
type Call = { url: string; method: string; auth: string | null; form: Record<string, string> | null; body: string | null };
let calls: Call[] = [];
let grant = { scope: `openid ${DOCS} https://www.googleapis.com/auth/userinfo.email`, email: "pat@acme.test", refresh: "1//refresh-pat" as string | null };
let revokeStatus = 200;
let refreshCount = 0;
let userinfo: { status: number; verified: unknown } = { status: 200, verified: true };
const fakeGoogle = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const h = new Headers(init?.headers);
  const raw = init?.body ? Buffer.from(init.body as string | Uint8Array).toString("utf8") : null;
  const form = h.get("content-type")?.startsWith("application/x-www-form-urlencoded") && raw ? Object.fromEntries(new URLSearchParams(raw)) : null;
  calls.push({ url: url.toString(), method: init?.method ?? "GET", auth: h.get("authorization"), form, body: raw });
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  if (url.pathname === "/token" && form?.grant_type === "authorization_code") {
    return json({ access_token: "ya29.from-code", expires_in: 3599, scope: grant.scope, token_type: "Bearer", ...(grant.refresh ? { refresh_token: grant.refresh } : {}) });
  }
  if (url.pathname === "/token" && form?.grant_type === "refresh_token") {
    refreshCount++;
    return form.refresh_token === "1//revoked" ? json({ error: "invalid_grant" }, 400) : json({ access_token: `ya29.refreshed-${refreshCount}`, expires_in: 3599 });
  }
  if (url.pathname === "/revoke") return new Response("", { status: revokeStatus });
  if (url.pathname === "/v1/userinfo") return json({ email: grant.email, email_verified: userinfo.verified }, userinfo.status);
  if (url.pathname.startsWith("/docs/v1/")) return json({ documentId: DOC_ID, ok: true });
  return json({ error: "not found" }, 404);
}) as typeof fetch;

const cfg = google.googleConfig({ GOOGLE_CONNECTION_CLIENT_ID: "client-123", GOOGLE_CONNECTION_CLIENT_SECRET: "shh", GOOGLE_CONNECTION_FAKE_BASE: FAKE, GOOGLE_ALLOWED_DOMAINS: "acme.test" })!;
addFilter("settings:userSecrets", (list: unknown[]) => [...list, google.googleForm(cfg, fakeGoogle)]);

const browser = (uid: 1 | 2, url: string) => new Request(`https://agents.example.com${url}`, { headers: { authorization: `Bearer ${jwt[uid]}` } });
const apiKey = (uid: number, url: string, method = "GET") => new Request(`https://agents.example.com${url}`, { method, headers: { authorization: `Bearer fg_key${uid}`, "content-type": "application/json" } });
const params = { params: Promise.resolve({ plugin: "google" }) };

async function connect(uid: 1 | 2 = 1): Promise<{ state: string; challenge: string; auth: URL }> {
  const res = await connectRoute.GET(browser(uid, "/api/manage/plugin-secrets/google/connect"), params);
  assert.equal(res.status, 302);
  const auth = new URL(res.headers.get("location")!);
  return { state: auth.searchParams.get("state")!, challenge: auth.searchParams.get("code_challenge")!, auth };
}
const callback = (uid: 1 | 2, q: Record<string, string>) =>
  callbackRoute.GET(browser(uid, `/api/manage/plugin-secrets/google/callback?${new URLSearchParams(q)}`), params);
const outcome = (res: Response) => {
  const loc = new URL(res.headers.get("location")!);
  return { result: loc.searchParams.get("result"), message: loc.searchParams.get("message"), hash: loc.hash, href: loc.href };
};
const saved = (uid = 1) => (getUserPluginSecret(uid, "google", "credentials") as { value: Record<string, string> } | null)?.value;

beforeEach(() => {
  calls = [];
  refreshCount = 0;
  revokeStatus = 200;
  userinfo = { status: 200, verified: true };
  grant = { scope: `openid ${DOCS} https://www.googleapis.com/auth/userinfo.email`, email: "pat@acme.test", refresh: "1//refresh-pat" };
  globalThis.fetch = fakeGoogle;
  for (const t of ["user_plugin_secrets", "connection_oauth_states", "session_connection_keys", "connection_proxy_log"]) db.prepare(`DELETE FROM ${t}`).run();
});

test("config: the connection client, else the sign-in client; a fake Google only on loopback", (t) => {
  t.mock.method(console, "warn", () => {});
  assert.equal(google.googleConfig({}), null);
  assert.equal(google.googleConfig({ GOOGLE_CLIENT_ID: "signin", GOOGLE_CLIENT_SECRET: "x" })?.clientId, "signin");
  assert.equal(google.googleConfig({ GOOGLE_CLIENT_ID: "signin", GOOGLE_CLIENT_SECRET: "x", GOOGLE_CONNECTION_CLIENT_ID: "conn", GOOGLE_CONNECTION_CLIENT_SECRET: "y" })?.clientId, "conn");
  assert.equal(google.endpointsFor("https://evil.example.net").token, "https://oauth2.googleapis.com/token");
  assert.equal(google.endpointsFor("http://10.0.0.5:9").token, "https://oauth2.googleapis.com/token");
  assert.equal(google.endpointsFor(FAKE).token, `${FAKE}/token`);
});

test("the browser sees a Connect button, never the hooks; typing values in is refused", async () => {
  const listed = await (await listRoute.GET(apiKey(1, "/api/manage/plugin-secrets"))).json();
  const g = listed.forms.find((f: { plugin: string }) => f.plugin === "google");
  assert.equal(g.connectLabel, "Connect with Google");
  assert.equal(g.sessionEnv, "AGENTS_GOOGLE_API");
  assert.deepEqual(g.fields, []);
  assert.ok(!JSON.stringify(listed).includes("shh") && !JSON.stringify(listed).includes("client-123"));
  const put = await saveRoute.PUT(new Request("https://agents.example.com/x", { method: "PUT", headers: { authorization: "Bearer fg_key1", "content-type": "application/json" }, body: "{}" }), params);
  assert.equal(put.status, 400);
  assert.match((await put.json()).error, /Connect with Google/);
});

test("connect: browser sign-ins only; offline access, consent, incremental scopes, PKCE S256", async () => {
  const viaKey = await connectRoute.GET(apiKey(1, "/api/manage/plugin-secrets/google/connect"), params);
  assert.equal(viaKey.status, 302);
  assert.equal(new URL(viaKey.headers.get("location")!).pathname, "/login", "an API key can't start a sign-in");
  const { auth, state, challenge } = await connect();
  assert.equal(auth.origin + auth.pathname, `${FAKE}/o/oauth2/v2/auth`);
  const q = Object.fromEntries(auth.searchParams);
  assert.deepEqual(
    { ...q, state: "-", code_challenge: "-" },
    { client_id: "client-123", redirect_uri: "https://agents.example.com/api/manage/plugin-secrets/google/callback", response_type: "code",
      scope: `openid email ${DOCS}`, access_type: "offline", prompt: "consent", include_granted_scopes: "true", state: "-", code_challenge: "-", code_challenge_method: "S256" },
  );
  assert.ok(state.length >= 40 && challenge.length >= 40);
  const row = db.prepare("SELECT state_hash, user_id FROM connection_oauth_states").get() as { state_hash: string; user_id: number };
  assert.equal(row.state_hash, createHash("sha256").update(state).digest("hex"), "only the state's hash is kept");
  assert.equal(row.user_id, 1);
});

test("callback: saves the refresh token encrypted with granted scopes and email; the verifier matches", async () => {
  const { state, challenge } = await connect();
  const res = await callback(1, { state, code: "4/code" });
  assert.deepEqual(outcome(res).result, "connected");
  assert.equal(outcome(res).hash, "#settings");
  assert.ok(!outcome(res).href.includes("refresh") && !outcome(res).href.includes("ya29"), "no token in the redirect");
  const exchange = calls.find((c) => c.form?.grant_type === "authorization_code")!;
  assert.equal(createHash("sha256").update(exchange.form!.code_verifier).digest("base64url"), challenge);
  assert.equal(exchange.form!.redirect_uri, "https://agents.example.com/api/manage/plugin-secrets/google/callback");
  assert.deepEqual(saved(), { refreshToken: "1//refresh-pat", scopes: grant.scope, email: "pat@acme.test" });
  const raw = db.prepare("SELECT ciphertext FROM user_plugin_secrets WHERE plugin = 'google'").get() as { ciphertext: string };
  assert.ok(!Buffer.from(raw.ciphertext, "base64").toString("latin1").includes("refresh-pat"), "encrypted at rest");
  assert.equal(outcome(await callback(1, { state, code: "4/again" })).result, "error", "a state is single use");
});

test("callback: refuses someone else's or a stale sign-in, a denial, a grant without Docs, and an outside domain", async () => {
  let s = await connect(1);
  const stolen = await callback(2, { state: s.state, code: "4/code" });
  assert.match(outcome(stolen).message!, /expired or wasn't started here/);
  assert.equal(saved(2), undefined);
  assert.equal(saved(1), undefined);

  s = await connect(1);
  db.prepare("UPDATE connection_oauth_states SET created_at = datetime('now', '-11 minutes')").run();
  assert.match(outcome(await callback(1, { state: s.state, code: "4/code" })).message!, /expired/);

  s = await connect(1);
  assert.match(outcome(await callback(1, { state: s.state, error: "access_denied" })).message!, /wasn't granted/);

  grant.scope = "openid https://www.googleapis.com/auth/userinfo.email";
  s = await connect(1);
  calls = [];
  assert.match(outcome(await callback(1, { state: s.state, code: "4/code" })).message!, /Docs access wasn't granted/);
  assert.ok(calls.some((c) => c.url.endsWith("/revoke") && c.form?.token === "1//refresh-pat"), "an unusable grant is revoked");
  assert.equal(saved(1), undefined);

  // Every refusal after Google issued tokens revokes them: the refresh token (which ends the
  // grant), or the access token when there is no refresh token.
  const refusedAndRevoked = async (why: RegExp, token: string) => {
    s = await connect(1);
    calls = [];
    assert.match(outcome(await callback(1, { state: s.state, code: "4/code" })).message!, why);
    assert.deepEqual(calls.filter((c) => c.url.endsWith("/revoke")).map((c) => c.form?.token), [token], `${why} revokes`);
    assert.equal(saved(1), undefined);
  };
  grant.scope = `openid ${DOCS}`;
  grant.email = "pat@gmail.example";
  await refusedAndRevoked(/from acme\.test/, "1//refresh-pat");

  grant.email = "pat@acme.test";
  userinfo = { status: 500, verified: true };
  await refusedAndRevoked(/answered 500 when asked which account/, "1//refresh-pat");

  userinfo = { status: 200, verified: false };
  await refusedAndRevoked(/hasn't verified this account's email/, "1//refresh-pat");
  userinfo = { status: 200, verified: undefined };
  await refusedAndRevoked(/hasn't verified/, "1//refresh-pat");

  userinfo = { status: 200, verified: true };
  grant.refresh = null;
  await refusedAndRevoked(/offline access/, "ya29.from-code");
});

test("test connection names the account and access; Remove revokes with Google and deletes, even if the revoke fails", async () => {
  setUserPluginSecret(1, "google", "credentials", { refreshToken: "1//refresh-pat", scopes: `openid ${DOCS}`, email: "pat@acme.test" });
  assert.deepEqual(await (await testRoute.POST(apiKey(1, "/x", "POST"), params)).json(), { ok: true, account: "pat@acme.test · Docs" });
  assert.deepEqual(await (await testRoute.POST(apiKey(2, "/x", "POST"), params)).json(), { ok: false, error: "Nothing saved yet" });

  calls = [];
  const gone = await (await saveRoute.DELETE(apiKey(1, "/x", "DELETE"), params)).json();
  assert.deepEqual(gone, { configured: false, updatedAt: null });
  assert.equal(calls.filter((c) => c.url === `${FAKE}/revoke`).map((c) => c.form?.token).join(), "1//refresh-pat");
  assert.equal(saved(1), undefined);

  setUserPluginSecret(1, "google", "credentials", { refreshToken: "1//refresh-pat", scopes: DOCS, email: "pat@acme.test" });
  revokeStatus = 503;
  const warned = await (await saveRoute.DELETE(apiKey(1, "/x", "DELETE"), params)).json();
  assert.match(warned.warning, /myaccount\.google\.com\/permissions/);
  assert.equal(saved(1), undefined, "removed here regardless");
});

test("sessions: Docs read, create and edit with a refreshed access token; nothing else", async () => {
  setUserPluginSecret(1, "google", "credentials", { refreshToken: "1//refresh-pat", scopes: `openid ${DOCS}`, email: "pat@acme.test" });
  const env = conn.connectionProxyEnv("t1", 1, { local: true, isolated: true, interactive: true });
  assert.ok(env.AGENTS_GOOGLE_API.endsWith("/google"));
  assert.ok(!Object.values(env).join(" ").includes("refresh"), "no token in the env");
  const key = env.AGENTS_GOOGLE_API.split("/")[5];
  const call = (rest: string, init: { method?: string; body?: string; search?: string; json?: boolean } = {}) => {
    const req = new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/google/${rest}${init.search ?? ""}`, {
      method: init.method ?? "GET",
      headers: { "x-agents-loopback": STAMP, ...(init.json === false ? {} : { "content-type": "application/json" }) },
      body: init.body,
    });
    return (proxyRoute as Record<string, (r: Request, c: unknown) => Promise<Response>>)[req.method](req, { params: Promise.resolve({ key, path: ["google", ...rest.split("/")] }) });
  };

  calls = [];
  assert.equal((await call(`docs/documents/${DOC_ID}`, { search: "?fields=title,body" })).status, 200);
  assert.equal((await call("docs/documents", { method: "POST", body: JSON.stringify({ title: "Draft" }) })).status, 200);
  assert.equal((await call(`docs/documents/${DOC_ID}:batchUpdate`, { method: "POST", body: JSON.stringify({ requests: [{ insertText: { text: "Hi", location: { index: 1 } } }] }) })).status, 200);
  const docCalls = calls.filter((c) => c.url.startsWith(`${FAKE}/docs/v1/`));
  assert.deepEqual(docCalls.map((c) => `${c.method} ${c.url.slice(FAKE.length)}`), [
    `GET /docs/v1/documents/${DOC_ID}?fields=title,body`, "POST /docs/v1/documents", `POST /docs/v1/documents/${DOC_ID}:batchUpdate`,
  ]);
  assert.ok(docCalls.every((c) => c.auth === "Bearer ya29.refreshed-1"), "one refresh, cached for the next calls");
  assert.equal(refreshCount, 1);

  const refused: Array<[string, Parameters<typeof call>[1], RegExp]> = [
    ["drive/files", {}, /path isn't allowed/],
    ["docs/documents", {}, /documents\/<id>/],
    [`docs/documents/${DOC_ID}`, { method: "DELETE" }, /can't delete/],
    [`docs/documents/${DOC_ID}`, { method: "PATCH", body: "{}" }, /can't delete or replace/],
    [`docs/documents/${DOC_ID}`, { search: "?access_token=x" }, /"access_token" isn't allowed/],
    [`docs/documents/${DOC_ID}:copy`, { method: "POST", body: "{}" }, /batchUpdate/],
    [`docs/documents/${DOC_ID}/permissions`, {}, /Only documents\.get/],
    ["docs/documents", { method: "POST", body: "{}", search: "?alt=media" }, /query string/],
    ["docs/documents", { method: "POST", body: "title=x", json: false }, /JSON body/],
    ["docs/documents/short", {}, /by its id/],
  ];
  for (const [path, init, why] of refused) {
    calls = [];
    const res = await call(path, init);
    assert.equal(res.status, 403, `${init?.method ?? "GET"} ${path}`);
    assert.match(await res.text(), why, path);
    assert.ok(!calls.some((c) => c.url.includes("/docs/v1/")), `${path} never reached Google`);
  }

  setUserPluginSecret(1, "google", "credentials", { refreshToken: "1//refresh-pat", scopes: "openid", email: "pat@acme.test" });
  assert.match(await (await call(`docs/documents/${DOC_ID}`)).text(), /Docs access isn't granted/);

  setUserPluginSecret(1, "google", "credentials", { refreshToken: "1//revoked", scopes: DOCS, email: "pat@acme.test" });
  const revoked = await call(`docs/documents/${DOC_ID}`);
  assert.equal(revoked.status, 502);
  assert.match(await revoked.text(), /reconnect/i);

  const theirs = conn.issueConnectionKey("t2", 2);
  const req = new Request(`http://127.0.0.1:3999/api/connection-proxy/${theirs}/google/docs/documents/${DOC_ID}`, { headers: { "x-agents-loopback": STAMP } });
  assert.equal((await proxyRoute.GET(req, { params: Promise.resolve({ key: theirs, path: ["google", "docs", "documents", DOC_ID] }) })).status, 403, "another person's pane gets nothing");
});

test("switched off (flag or client gone): only people already connected see Google, and they can only Remove, which revokes", async () => {
  // Stand in for the plugin's flag-off form (the first registration per plugin wins).
  let off = true;
  addFilter("settings:userSecrets", (list: Array<{ plugin: string }>) => (off ? list.map((f) => (f.plugin === "google" ? google.googleRemoveOnlyForm(google.endpointsFor(FAKE), fakeGoogle) : f)) : list), 20);
  try {
    setUserPluginSecret(1, "google", "credentials", { refreshToken: "1//refresh-pat", scopes: DOCS, email: "pat@acme.test" });
    const listed = async (uid: number) => (await (await listRoute.GET(apiKey(uid, "/api/manage/plugin-secrets"))).json()).forms.filter((f: { plugin: string }) => f.plugin === "google");
    assert.deepEqual(await listed(2), [], "nothing saved: no card");
    const [card] = await listed(1);
    assert.equal(card.removeOnly, true);
    assert.equal(card.configured, true);
    assert.ok(!card.connectLabel && !card.testable && !card.sessionEnv, "no Connect, Test or session access");

    assert.equal((await connectRoute.GET(browser(1, "/api/manage/plugin-secrets/google/connect"), params)).status, 404);
    assert.equal((await testRoute.POST(apiKey(1, "/x", "POST"), params)).status, 404);
    const put = await saveRoute.PUT(new Request("https://agents.example.com/x", { method: "PUT", headers: { authorization: "Bearer fg_key1", "content-type": "application/json" }, body: "{}" }), params);
    assert.equal(put.status, 400);
    assert.equal(conn.connectionProxyEnv("t-off", 1, { local: true, isolated: true, interactive: true }).AGENTS_GOOGLE_API, undefined);

    calls = [];
    assert.deepEqual(await (await saveRoute.DELETE(apiKey(1, "/x", "DELETE"), params)).json(), { configured: false, updatedAt: null });
    assert.deepEqual(calls.filter((c) => c.url === `${FAKE}/revoke`).map((c) => c.form?.token), ["1//refresh-pat"]);
    assert.equal(saved(1), undefined);

    // A row with no refresh token has nothing to revoke: Google isn't asked.
    setUserPluginSecret(1, "google", "credentials", { scopes: DOCS, email: "pat@acme.test" });
    calls = [];
    assert.deepEqual(await (await saveRoute.DELETE(apiKey(1, "/x", "DELETE"), params)).json(), { configured: false, updatedAt: null });
    assert.equal(calls.length, 0);
  } finally {
    off = false;
  }
});

test("the plugin offers Connect only with a client and session connections on; otherwise remove-only", () => {
  const env = { ...process.env };
  const mine = () => (applyFilters("settings:userSecrets", []) as Array<{ plugin: string; connect?: unknown; removeOnly?: boolean }>).filter((f) => f.plugin === "google").slice(1);
  try {
    Object.assign(process.env, { GOOGLE_CONNECTION_CLIENT_ID: "c", GOOGLE_CONNECTION_CLIENT_SECRET: "s" });
    google.default.register(addFilter);
    delete process.env.GOOGLE_CONNECTION_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_ID;
    google.default.register(addFilter);
    assert.deepEqual(mine().map((f) => (f.removeOnly ? "remove-only" : f.connect ? "connect" : "?")), ["connect", "remove-only"], "flag on: Connect with a client, remove-only without");
    process.env.STRANGER_AGENTS_FEATURES = "sessions";
    assert.deepEqual(mine().map((f) => (f.removeOnly ? "remove-only" : "connect")), ["remove-only", "remove-only"], "flag off: remove-only either way");
  } finally {
    process.env = env;
  }
});

test("parseGoogleAccess defaults to docs, deduplicates, and lets drive subsume drive-readonly", () => {
  assert.deepEqual(google.parseGoogleAccess(undefined), ["docs"]);
  assert.deepEqual(google.parseGoogleAccess(""), ["docs"]);
  assert.deepEqual(google.parseGoogleAccess("docs,drive"), ["docs", "drive"]);
  assert.deepEqual(google.parseGoogleAccess("docs, drive-readonly"), ["docs", "drive-readonly"]);
  assert.deepEqual(google.parseGoogleAccess("drive-readonly,docs,drive"), ["docs", "drive"]);
  assert.deepEqual(google.parseGoogleAccess("bogus"), ["docs"]);
  assert.equal(google.endpointsFor(FAKE).drive, `${FAKE}/drive/v3`);
  assert.equal(google.endpointsFor(FAKE).driveUpload, `${FAKE}/upload/drive/v3`);
});

test("Drive access (docs,drive & docs,drive-readonly): OAuth scopes, streaming downloads, resumable uploads, Trash, and strict guardrails", async () => {
  const DRIVE = "https://www.googleapis.com/auth/drive";
  const DRIVE_RO = "https://www.googleapis.com/auth/drive.readonly";
  const FILE_ID = "1FileIdExample_0123456789abcdef";
  const FOLDER_ID = "1FolderIdExample_0123456789abcd";
  const DRIVE_ID = "0ALSharedDriveId_0123456789abc";

  const driveCfg = google.googleConfig({
    GOOGLE_CONNECTION_CLIENT_ID: "client-123",
    GOOGLE_CONNECTION_CLIENT_SECRET: "shh",
    GOOGLE_CONNECTION_FAKE_BASE: FAKE,
    GOOGLE_ALLOWED_DOMAINS: "acme.test",
    GOOGLE_CONNECTION_ACCESS: "docs,drive",
  })!;
  assert.deepEqual(driveCfg.access, ["docs", "drive"]);

  let overrideForm: unknown = null;
  addFilter(
    "settings:userSecrets",
    (list: Array<{ plugin: string }>) => (overrideForm ? list.map((f) => (f.plugin === "google" ? overrideForm : f)) : list),
    25,
  );

  const driveFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const h = new Headers(init?.headers);
    if (url.pathname.startsWith("/drive/v3/") || url.pathname.startsWith("/upload/drive/v3/")) {
      const raw = init?.body ? Buffer.from(init.body as string | Uint8Array).toString("utf8") : null;
      calls.push({ url: url.toString(), method: init?.method ?? "GET", auth: h.get("authorization"), form: null, body: raw });
      if (url.pathname === `/drive/v3/files/${FILE_ID}` && url.searchParams.get("alt") === "media") {
        return new Response("MP4BYTES", {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "8", etag: '"v1"', "accept-ranges": "bytes" },
        });
      }
      if (url.pathname.startsWith("/upload/drive/v3/")) {
        return new Response("", {
          status: 200,
          headers: { "content-type": "application/json", location: `${FAKE}/upload/resumable/session-1` },
        });
      }
      return new Response(JSON.stringify({ ok: true, id: FILE_ID }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return fakeGoogle(input, init);
  }) as typeof fetch;

  overrideForm = google.googleForm(driveCfg, driveFetch);
  globalThis.fetch = driveFetch;

  try {
    // 1. OAuth requests Docs + Drive scopes and incremental connect saves both
    const { state, auth } = await connect();
    assert.equal(auth.searchParams.get("scope"), `openid email ${DOCS} ${DRIVE}`);
    grant.scope = `openid ${DOCS} ${DRIVE} https://www.googleapis.com/auth/userinfo.email`;
    assert.equal(outcome(await callback(1, { state, code: "4/code" })).result, "connected");
    assert.deepEqual(await (await testRoute.POST(apiKey(1, "/x", "POST"), params)).json(), { ok: true, account: "pat@acme.test · Docs, Drive" });

    // Partial grant (Docs only while instance expects Docs+Drive): Docs works, Drive tells user to reconnect
    const key = conn.connectionProxyEnv("t-drive", 1, { local: true, isolated: true, interactive: true }).AGENTS_GOOGLE_API.split("/")[5];
    const call = (rest: string, init: { method?: string; body?: string; search?: string; headers?: Record<string, string> } = {}) => {
      const req = new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/google/${rest}${init.search ?? ""}`, {
        method: init.method ?? "GET",
        headers: {
          "x-agents-loopback": STAMP,
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
        body: init.body,
      });
      return (proxyRoute as Record<string, (r: Request, c: unknown) => Promise<Response>>)[req.method](req, {
        params: Promise.resolve({ key, path: ["google", ...rest.split("/")] }),
      });
    };

    setUserPluginSecret(1, "google", "credentials", { refreshToken: "1//refresh-pat", scopes: `openid ${DOCS}`, email: "pat@acme.test" });
    assert.equal((await call(`docs/documents/${DOC_ID}`)).status, 200);
    const needDrive = await call("drive/files");
    assert.equal(needDrive.status, 403);
    assert.match(await needDrive.text(), /Connect with Google again/);

    // 2. Full Docs + Drive token: verify allowed Drive reads, media streaming, exports, folders, copy, Trash, resumable uploads
    setUserPluginSecret(1, "google", "credentials", { refreshToken: "1//refresh-pat", scopes: `openid ${DOCS} ${DRIVE}`, email: "pat@acme.test" });
    calls = [];

    assert.equal((await call("drive/drives", { search: "?fields=drives(id,name)&pageSize=10" })).status, 200);
    assert.equal((await call(`drive/drives/${DRIVE_ID}`, { search: "?fields=id,name" })).status, 200);
    assert.equal((await call("drive/files", { search: "?corpora=allDrives&supportsAllDrives=true&includeItemsFromAllDrives=true&q=trashed%20%3D%20false" })).status, 200);
    const media = await call(`drive/files/${FILE_ID}`, { search: "?alt=media&supportsAllDrives=true", headers: { range: "bytes=0-7" } });
    assert.equal(media.status, 200);
    assert.equal(media.headers.get("etag"), '"v1"');
    assert.equal(media.headers.get("content-length"), "8");
    assert.equal(await media.text(), "MP4BYTES");

    assert.equal((await call(`drive/files/${FILE_ID}/export`, { search: "?mimeType=text/plain" })).status, 200);
    assert.equal((await call("drive/files", { method: "POST", search: "?supportsAllDrives=true", body: JSON.stringify({ name: "Subfolder", mimeType: "application/vnd.google-apps.folder", parents: [FOLDER_ID] }) })).status, 200);
    assert.equal((await call(`drive/files/${FILE_ID}/copy`, { method: "POST", search: "?supportsAllDrives=true", body: JSON.stringify({ name: "Copy", parents: [FOLDER_ID] }) })).status, 200);
    assert.equal((await call(`drive/files/${FILE_ID}`, { method: "PATCH", search: `?addParents=${FOLDER_ID}&removeParents=oldParent&supportsAllDrives=true`, body: JSON.stringify({ name: "Renamed.mp4", trashed: true }) })).status, 200);
    assert.equal((await call(`drive/files/${FILE_ID}`, { method: "PATCH", search: "?supportsAllDrives=true", body: JSON.stringify({ trashed: false }) })).status, 200);

    const upInit = await call("drive-upload/files", {
      method: "POST",
      search: "?uploadType=resumable&supportsAllDrives=true",
      headers: { "x-upload-content-type": "video/mp4", "x-upload-content-length": "1234" },
      body: JSON.stringify({ name: "clip.mp4", parents: [FOLDER_ID], mimeType: "video/mp4" }),
    });
    assert.equal(upInit.status, 200);
    assert.equal(upInit.headers.get("location"), `${FAKE}/upload/resumable/session-1`);
    assert.equal((await call(`drive-upload/files/${FILE_ID}`, { method: "PATCH", search: "?uploadType=resumable&supportsAllDrives=true", body: JSON.stringify({ name: "clip.mp4" }) })).status, 200);

    // 3. Guardrails: block permanent delete, permissions, sharing-policy fields, non-resumable upload, unsafe queries
    const refused: Array<[string, Parameters<typeof call>[1], RegExp]> = [
      [`drive/files/${FILE_ID}`, { method: "DELETE" }, /Trash/i],
      ["drive/files/emptyTrash", { method: "DELETE" }, /Trash/i],
      [`drive/drives/${DRIVE_ID}`, { method: "DELETE" }, /Trash/i],
      ["drive/files/emptyTrash", {}, /files, exports/],
      ["drive/files/generateIds", {}, /files, exports/],
      [`drive/files/${FILE_ID}/permissions`, {}, /files, exports/],
      [`drive/files/${FILE_ID}/permissions`, { method: "POST", body: "{}" }, /Only POST files/],
      [`drive/files/${FILE_ID}/revisions`, {}, /files, exports/],
      [`drive/files/${FILE_ID}/comments`, {}, /files, exports/],
      ["drive/changes", {}, /files, exports/],
      [`drive/files/${FILE_ID}`, { method: "PATCH", body: JSON.stringify({ writersCanShare: false }) }, /"writersCanShare" isn't allowed/],
      [`drive/files/${FILE_ID}`, { method: "PATCH", body: JSON.stringify({ copyRequiresWriterPermission: true }) }, /"copyRequiresWriterPermission" isn't allowed/],
      [`drive/files/${FILE_ID}`, { method: "PUT", body: "{}" }, /can't run PUT/],
      ["drive/drives", { search: "?useDomainAdminAccess=true" }, /"useDomainAdminAccess" isn't allowed/],
      [`drive/files/${FILE_ID}/export`, {}, /mimeType/],
      [`drive/files/${FILE_ID}`, { search: "?alt=weird" }, /"alt" may only be/],
      [`drive/files/${FILE_ID}`, { search: "?alt=media&acknowledgeAbuse=true" }, /"acknowledgeAbuse" isn't allowed/],
      ["drive/files", { search: "?fields=files(id,permissions)" }, /"fields" cannot request/],
      [`drive/files/${FILE_ID}`, { search: "?fields=permissionIds" }, /"fields" cannot request/],
      [`drive/files/${FILE_ID}`, { search: "?fields=*" }, /"fields" cannot request/],
      [`drive/files/${FILE_ID}`, { search: "?fields=id&fields=permissions(emailAddress,role)" }, /"fields" cannot request/],
      ["drive-upload/files", { method: "POST", search: "?uploadType=media", body: JSON.stringify({ name: "x" }) }, /resumable/],
      ["drive-upload/files", { method: "POST", search: "?uploadType=multipart", body: JSON.stringify({ name: "x" }) }, /resumable/],
      ["drive-upload/files", { method: "PUT", search: "?uploadType=resumable" }, /Only resumable POST/],
    ];
    for (const [path, init, why] of refused) {
      calls = [];
      const res = await call(path, init);
      assert.equal(res.status, 403, `${init?.method ?? "GET"} ${path}`);
      assert.match(await res.text(), why, path);
      assert.equal(calls.length, 0, `${path} never reached Google`);
    }

    // 4. drive-readonly config blocks writes and uploads even if saved token has full drive scope
    const roCfg = google.googleConfig({
      GOOGLE_CONNECTION_CLIENT_ID: "client-123",
      GOOGLE_CONNECTION_CLIENT_SECRET: "shh",
      GOOGLE_CONNECTION_FAKE_BASE: FAKE,
      GOOGLE_CONNECTION_ACCESS: "docs,drive-readonly",
    })!;
    assert.deepEqual(roCfg.access, ["docs", "drive-readonly"]);
    overrideForm = google.googleForm(roCfg, driveFetch);
    setUserPluginSecret(1, "google", "credentials", { refreshToken: "1//refresh-pat", scopes: `openid ${DOCS} ${DRIVE_RO}`, email: "pat@acme.test" });
    assert.equal((await call("drive/files")).status, 200);
    assert.equal((await call("drive/files", { method: "POST", body: JSON.stringify({ name: "x" }) })).status, 403);
    assert.equal((await call(`drive/files/${FILE_ID}`, { method: "PATCH", body: JSON.stringify({ name: "x" }) })).status, 403);
    assert.equal((await call("drive-upload/files", { method: "POST", search: "?uploadType=resumable" })).status, 403);
  } finally {
    overrideForm = null;
  }
});
