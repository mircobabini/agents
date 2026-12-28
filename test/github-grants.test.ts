// Lending GitHub to sessions (lib/sessions/github-grants.ts, lib/github-account.ts) and the
// loopback proxy that adds the lent token (app/api/github-proxy/[key]/[...path]/route.ts).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "github-grants-"));
process.env.DATA_DIR = tmp;
process.env.STRANGER_AGENTS_FEATURES = "sessions,sessions.github_grants";
process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
process.env.PORT = "3999";
const STAMP = "s".repeat(48);
process.env.STRANGER_AGENTS_LOOPBACK_STAMP = STAMP;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const grants = await import("../lib/sessions/github-grants" + ".ts");
const account = await import("../lib/github-account" + ".ts");
const { getDb } = await import("../lib/db" + ".ts");
const proxyRoute = await import("../app/api/github-proxy/[key]/[...path]/route" + ".ts");

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; rmSync(tmp, { recursive: true, force: true }); });

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (1, 'acme@example.com', 'Acme', 'member')").run();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (2, 'botley@example.com', 'Botley', 'member')").run();

const PAT = `github_pat_${"A1b2".repeat(15)}`;
const CLASSIC_PAT = `ghp_${"A1b2".repeat(9)}`;
const okUser = (async () => new Response(JSON.stringify({ login: "acme", id: 4242, name: "Acme Person" }), { status: 200 })) as typeof fetch;

type Seen = { url: string; method: string; auth: string | null; body: string | null };
let seen: Seen[] = [];
function fakeGitHub(status = 200) {
  seen = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    const body = init?.body ? await new Response(init.body as BodyInit).text() : null;
    seen.push({ url: String(input), method: init?.method ?? "GET", auth: h.get("authorization"), body });
    return new Response("upstream-ok", { status, headers: { "content-type": "application/x-git-receive-pack-result", "www-authenticate": "Basic" } });
  }) as typeof fetch;
}

const proxy = (key: string, rest: string, init: { method?: string; body?: string; loopback?: boolean; search?: string } = {}) => {
  const path = rest.split("/");
  const request = new Request(`http://127.0.0.1:3999/api/github-proxy/${key}/${rest}${init.search ?? ""}`, {
    method: init.method ?? "GET",
    headers: { "x-agents-loopback": init.loopback === false ? "1" : STAMP, "content-type": "application/x-git-receive-pack-request" },
    body: init.body,
  });
  const handler = (proxyRoute as Record<string, (r: Request, c: { params: Promise<{ key: string; path: string[] }> }) => Promise<Response>>)[request.method];
  return handler(request, { params: Promise.resolve({ key, path }) });
};
const logRows = () => db.prepare("SELECT method, target, authed, status FROM github_proxy_log ORDER BY id").all() as Array<{ method: string; target: string; authed: number; status: number }>;

beforeEach(() => {
  globalThis.fetch = realFetch;
  db.prepare("DELETE FROM session_github_grants").run();
  db.prepare("DELETE FROM github_proxy_log").run();
  db.prepare("DELETE FROM user_plugin_secrets").run();
});

test("token: checked with GitHub, saved encrypted with its login, never returned", async () => {
  await assert.rejects(account.saveGitHubToken(1, "not-a-token", okUser), /doesn't look like a GitHub token/);
  await assert.rejects(account.saveGitHubToken(1, PAT, (async () => new Response("{}", { status: 401 })) as typeof fetch), /didn't accept/);
  const s = await account.saveGitHubToken(1, ` ${PAT}\n`, okUser);
  assert.deepEqual({ ...s, updatedAt: null }, { connected: true, login: "acme", last4: PAT.slice(-4), updatedAt: null, commitEmail: "4242+acme@users.noreply.github.com", commitEmailCustom: false, commitEmailSource: "github" });
  assert.ok(!JSON.stringify(s).includes(PAT));
  const raw = db.prepare("SELECT ciphertext FROM user_plugin_secrets WHERE user_id = 1").get() as { ciphertext: string };
  assert.ok(!raw.ciphertext.includes(PAT), "encrypted at rest");
  assert.equal(account.gitHubToken(1), PAT);
  const classic = await account.saveGitHubToken(1, CLASSIC_PAT, okUser);
  assert.deepEqual({ ...classic, updatedAt: null }, { connected: true, login: "acme", last4: CLASSIC_PAT.slice(-4), updatedAt: null, commitEmail: "4242+acme@users.noreply.github.com", commitEmailCustom: false, commitEmailSource: "github" });
  assert.ok(!JSON.stringify(classic).includes(CLASSIC_PAT));
  const rawClassic = db.prepare("SELECT ciphertext FROM user_plugin_secrets WHERE user_id = 1").get() as { ciphertext: string };
  assert.ok(!rawClassic.ciphertext.includes(CLASSIC_PAT), "classic token encrypted at rest");
  assert.equal(account.gitHubToken(1), CLASSIC_PAT);
  assert.equal(account.deleteGitHubToken(1).connected, false);
  assert.equal(account.gitHubToken(1), null);
});

test("pane env rewrites github.com remotes to the proxy, and is empty for remote servers or with the flag off", () => {
  const env = grants.gitHubProxyEnv("t1", 1, { local: true, isolated: true });
  assert.equal(env.GIT_CONFIG_COUNT, "3");
  assert.equal(env.GIT_CONFIG_VALUE_2, "ssh://git@github.com/");
  assert.match(env.GIT_CONFIG_KEY_0, /^url\.http:\/\/127\.0\.0\.1:3999\/api\/github-proxy\/[A-Za-z0-9_-]{32}\/github\.com\/\.insteadOf$/);
  assert.equal(env.GIT_CONFIG_VALUE_0, "https://github.com/");
  assert.equal(env.GIT_CONFIG_VALUE_1, "git@github.com:");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.ok(env.AGENTS_GITHUB_API.endsWith("/api"));
  assert.ok(!Object.values(env).some((v) => v.includes("github_pat_")), "the token is never in the env");
  assert.deepEqual(grants.gitHubProxyEnv("t2", 1, { local: false, isolated: true }), {});
  const shared = grants.gitHubProxyEnv("t4", 1, { local: true, isolated: false });
  assert.deepEqual(Object.keys(shared).sort(), ["GIT_AUTHOR_EMAIL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME"], "a pane as the app's own user: who commits, but no proxy");
  assert.deepEqual(grants.grantStatus("t4"), { lent: false, expiresAt: null });
  assert.equal(grants.lendGitHub("t4", 1, 15), false, "no key, so nothing to lend");
  assert.deepEqual(grants.gitHubProxyEnv("t3", 1, { local: true, isolated: true, enabled: () => false }), {});
});

test("lending: a window that expires, can be stopped, and survives a new pane key", () => {
  const key = grants.issueProxyKey("t1", 1);
  assert.deepEqual(grants.resolveProxyKey(key), { threadId: "t1", userId: 1, lent: false, lentUntil: null });
  assert.equal(grants.lendGitHub("t1", 2, 15), false, "only the session's owner lends");
  assert.equal(grants.lendGitHub("t1", 1, 15), true);
  assert.equal(grants.resolveProxyKey(key)?.lent, true);
  const next = grants.issueProxyKey("t1", 1);
  assert.equal(grants.resolveProxyKey(key), null, "the old pane's key stops working");
  assert.equal(grants.resolveProxyKey(next)?.lent, true, "the window carries over to the resumed pane");
  db.prepare("UPDATE session_github_grants SET expires_at = '2000-01-01 00:00:00'").run();
  assert.equal(grants.resolveProxyKey(next)?.lent, false);
  assert.deepEqual(grants.grantStatus("t1"), { lent: false, expiresAt: null });
  grants.lendGitHub("t1", 1, 10_000);
  const exp = Date.parse(grants.grantStatus("t1").expiresAt!.replace(" ", "T") + "Z");
  assert.ok(exp - Date.now() <= grants.MAX_GRANT_MINUTES * 60_000 + 5_000, "capped");
  grants.stopLending("t1");
  assert.equal(grants.grantStatus("t1").lent, false);
  assert.equal(grants.lendGitHub("nope", 1, 15), false, "no key, nothing to lend");
});

test("upstream allowlist: git smart-http and a few REST calls only", () => {
  assert.equal(grants.upstreamFor("GET", "github.com/acme/widgets.git/info/refs", "?service=git-upload-pack")?.push, false);
  assert.equal(grants.upstreamFor("GET", "github.com/acme/widgets/info/refs", "?service=git-receive-pack")?.push, true);
  assert.equal(grants.upstreamFor("POST", "github.com/acme/widgets.git/git-receive-pack", "")?.push, true);
  assert.equal(grants.upstreamFor("POST", "github.com/acme/widgets.git/git-upload-pack", "")?.url, "https://github.com/acme/widgets.git/git-upload-pack");
  assert.equal(grants.upstreamFor("GET", "github.com/acme/widgets/archive/main.zip", ""), null);
  assert.equal(grants.upstreamFor("GET", "github.com/acme/../evil/info/refs", ""), null);
  assert.equal(grants.upstreamFor("POST", "api/repos/acme/widgets/pulls", "")?.url, "https://api.github.com/repos/acme/widgets/pulls");
  assert.equal(grants.upstreamFor("POST", "api/repos/acme/widgets/issues/12/comments", "")?.kind, "api");
  assert.equal(grants.upstreamFor("POST", "api/repos/acme/widgets/pulls/12/reviews", ""), null, "no approving as the lender");
  assert.equal(grants.upstreamFor("GET", "api/repos/acme/widgets/pulls/3", "")?.kind, "api");
  assert.equal(grants.upstreamFor("DELETE", "api/repos/acme/widgets", ""), null, "no deletes");
  assert.equal(grants.upstreamFor("POST", "api/user/repos", ""), null);
  assert.equal(grants.upstreamFor("PUT", "api/repos/acme/widgets/collaborators/x", ""), null);
  assert.equal(grants.upstreamFor("POST", "api/repos/acme/widgets/git/refs", ""), null);
  assert.equal(grants.upstreamFor("GET", "evil.example.com/acme/widgets/info/refs", ""), null);
});

test("proxy: loopback and a live key only", async () => {
  fakeGitHub();
  const key = grants.issueProxyKey("t1", 1);
  assert.equal((await proxy(key, "github.com/acme/widgets/info/refs", { loopback: false, search: "?service=git-upload-pack" })).status, 404);
  assert.equal((await proxy("wrong-key", "github.com/acme/widgets/info/refs", { search: "?service=git-upload-pack" })).status, 404);
  assert.equal(seen.length, 0);
});

test("proxy: reads pass through without a token; pushes and API writes need GitHub lent", async () => {
  await account.saveGitHubToken(1, PAT, okUser);
  fakeGitHub();
  const key = grants.issueProxyKey("t1", 1);
  const fetchRes = await proxy(key, "github.com/acme/widgets.git/info/refs", { search: "?service=git-upload-pack" });
  assert.equal(fetchRes.status, 200);
  assert.equal(seen[0].auth, null, "not lent: no token on reads");
  assert.equal(fetchRes.headers.get("www-authenticate"), null);

  const push = await proxy(key, "github.com/acme/widgets.git/info/refs", { search: "?service=git-receive-pack" });
  assert.equal(push.status, 403);
  assert.match(await push.text(), /Lend GitHub/);
  const pr = await proxy(key, "api/repos/acme/widgets/pulls", { method: "POST", body: "{}" });
  assert.equal(pr.status, 403);
  assert.equal(seen.length, 1, "refused calls never reach GitHub");

  grants.lendGitHub("t1", 1, 15);
  const lentPush = await proxy(key, "github.com/acme/widgets.git/git-receive-pack", { method: "POST", body: "PACK-bytes" });
  assert.equal(lentPush.status, 200);
  assert.equal(await lentPush.text(), "upstream-ok");
  const last = seen.at(-1)!;
  assert.equal(last.url, "https://github.com/acme/widgets.git/git-receive-pack");
  assert.equal(last.body, "PACK-bytes");
  assert.equal(last.auth, `Basic ${Buffer.from(`x-access-token:${PAT}`).toString("base64")}`);
  assert.ok(!(await (await proxy(key, "api/repos/acme/widgets/pulls", { method: "POST", body: "{\"title\":\"x\"}" })).text()).includes(PAT));
  assert.equal(seen.at(-1)!.auth, `Bearer ${PAT}`);

  assert.equal((await proxy(key, "api/repos/acme/widgets/git/refs", { method: "POST", body: "{}" })).status, 403, "not on the allowlist even when lent");
  const rows = logRows();
  assert.deepEqual(rows.map((r) => [r.method, r.authed, r.status]), [["GET", 0, 200], ["GET", 0, 403], ["POST", 0, 403], ["POST", 1, 200], ["POST", 1, 200], ["POST", 0, 403]]);
  assert.ok(rows.every((r) => !r.target.includes(PAT)));
});

test("proxy: GitHub's 401 becomes a 403 that says what to do (git would ask for a password)", async () => {
  await account.saveGitHubToken(1, PAT, okUser);
  const key = grants.issueProxyKey("t1", 1);
  grants.lendGitHub("t1", 1, 15);
  fakeGitHub(401);
  const res = await proxy(key, "github.com/acme/private.git/info/refs", { search: "?service=git-upload-pack" });
  assert.equal(res.status, 403);
  assert.match(await res.text(), /refused the lent token/);
});

test("commit identity: chosen email, else GitHub no-reply, else sign-in email; the app name as author", async () => {
  assert.deepEqual(account.commitIdentity(1), { name: "Acme", email: "acme@example.com", source: "signin" });
  await account.saveGitHubToken(1, PAT, okUser);
  assert.deepEqual(account.commitIdentity(1), { name: "Acme", email: "4242+acme@users.noreply.github.com", source: "github" });
  assert.throws(() => account.setCommitEmail(1, "not an email"), /email address/);
  assert.throws(() => account.setCommitEmail(1, "a@b.co\nX-Evil: 1"), /email address/);
  const st = account.setCommitEmail(1, " Acme.Dev@example.com ");
  assert.equal(st.commitEmail, "Acme.Dev@example.com");
  assert.equal(st.commitEmailSource, "custom");
  assert.equal(account.commitIdentity(1)?.email, "Acme.Dev@example.com");
  assert.equal(account.setCommitEmail(1, null).commitEmailSource, "github", "back to the default");
  account.setCommitEmail(1, "acme.dev@example.com");
  account.deleteGitHubToken(1);
  assert.equal(account.commitIdentity(1)?.email, "acme.dev@example.com", "a chosen email outlives the token");
});

test("pane env: git author and committer are the person who started the session", async () => {
  await account.saveGitHubToken(2, PAT, okUser);
  const env = grants.gitHubProxyEnv("t9", 2, { local: true, isolated: true });
  assert.equal(env.GIT_AUTHOR_NAME, "Botley");
  assert.equal(env.GIT_AUTHOR_EMAIL, "4242+acme@users.noreply.github.com");
  assert.equal(env.GIT_COMMITTER_NAME, "Botley");
  assert.equal(env.GIT_COMMITTER_EMAIL, env.GIT_AUTHOR_EMAIL);
  assert.ok(!Object.values(env).some((v) => /[\r\n\0]/.test(v)));
});

test("round 1: encoded or dot-segment paths never reach GitHub", async () => {
  for (const rest of [
    "api/repos/a/b/%2e%2e/%2e%2e/%2e%2e/user/emails",
    "api/repos/a/b/%252e%252e/user/emails",
    "api/repos/a/b/./../../user/keys",
    "api/repos/../user/emails",
    "api/repos/a/b/x\\..\\..\\user",
    "github.com/a/../b/info/refs",
  ]) assert.equal(grants.upstreamFor("GET", rest, ""), null, rest);
  await account.saveGitHubToken(1, PAT, okUser);
  const key = grants.issueProxyKey("t1", 1);
  grants.lendGitHub("t1", 1, 15);
  fakeGitHub();
  const res = await proxy(key, "api/repos/a/b/%2e%2e/%2e%2e/%2e%2e/user/emails");
  assert.equal(res.status, 403);
  assert.equal(seen.length, 0);
});

test("round 1: +15 extends a live window instead of resetting it", () => {
  grants.issueProxyKey("t1", 1);
  grants.lendGitHub("t1", 1, 15);
  const first = Date.parse(grants.grantStatus("t1").expiresAt!.replace(" ", "T") + "Z");
  grants.lendGitHub("t1", 1, 15);
  const second = Date.parse(grants.grantStatus("t1").expiresAt!.replace(" ", "T") + "Z");
  assert.ok(second - first >= 14 * 60_000, `extended by ${(second - first) / 60_000} min`);
});

test("round 1: closing, adopting over, or continuing a session handles its key", () => {
  const key = grants.issueProxyKey("t1", 1);
  grants.lendGitHub("t1", 1, 15);
  grants.moveProxyKey("t1", "t2");
  assert.equal(grants.resolveProxyKey(key)?.threadId, "t2", "continued after /clear: the pane's key follows it");
  assert.equal(grants.grantStatus("t2").lent, true);
  grants.forgetProxyKey("t2");
  assert.equal(grants.resolveProxyKey(key), null, "closed: the key stops working");
  assert.equal(grants.lendGitHub("t2", 1, 15), false);
});

test("round 1: the proxy needs this boot's loopback stamp, not just any header", async () => {
  const key = grants.issueProxyKey("t1", 1);
  assert.equal(grants.isLoopbackStamp("1"), false);
  assert.equal(grants.isLoopbackStamp(STAMP), true);
  assert.equal((await proxy(key, "github.com/acme/widgets/info/refs", { loopback: false, search: "?service=git-upload-pack" })).status, 404);
});

test("round 2: GitHub redirects stay on the proxy; others are dropped", () => {
  assert.equal(grants.proxiedLocation("https://github.com/acme/new-name.git/info/refs?service=git-upload-pack", "K"), "http://127.0.0.1:3999/api/github-proxy/K/github.com/acme/new-name.git/info/refs?service=git-upload-pack");
  assert.equal(grants.proxiedLocation("https://api.github.com/repositories/1/pulls", "K"), "http://127.0.0.1:3999/api/github-proxy/K/api/repositories/1/pulls");
  assert.equal(grants.proxiedLocation("https://evil.example.com/x", "K"), null);
  assert.equal(grants.proxiedLocation("http://github.com/x", "K"), null);
  assert.equal(grants.proxiedLocation(null, "K"), null);
});
