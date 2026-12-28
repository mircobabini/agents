// Shared admin-managed YouTube connection (plugins/youtube, settings:sharedSecrets,
// shared-secrets connect/callback routes, sessions:proxies) and YouTube session proxy rules.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prevCwd = process.cwd();
const tmp = mkdtempSync(join(tmpdir(), "youtube-connection-"));
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [{ id: "claude-team", label: "Claude Code", kind: "claude", models: [], args: [] }],
  servers: {
    marketing: { socket: join(tmp, "marketing.sock"), defaultCwd: join(tmp, "marketing"), runAs: "acme-mkt", fileHelper: "/bin/true" },
  },
}));
process.env.DATA_DIR = tmp;
process.env.STRANGER_AGENTS_FEATURES = "sessions,sessions.connections";
process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
process.env.STRANGER_AGENTS_URL = "https://agents.example.com";
process.env.PORT = "3999";
process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
const STAMP = "s".repeat(48);
process.env.STRANGER_AGENTS_LOOPBACK_STAMP = STAMP;
register("../scripts/test-ts-loader.mjs", import.meta.url);
process.chdir(tmp);

const youtube = await import("../plugins/youtube/index" + ".ts");
const conn = await import("../lib/sessions/connection-proxy" + ".ts");
const { addFilter, applyFilters } = await import("../lib/plugins/hooks" + ".ts");
const { getDb, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const { createSessionToken } = await import("../lib/auth" + ".ts");
const { getSharedPluginSecret, setSharedPluginSecret } = await import("../lib/secrets" + ".ts");
const connectRoute = await import("../app/api/manage/shared-secrets/[plugin]/connect/route" + ".ts");
const callbackRoute = await import("../app/api/manage/shared-secrets/[plugin]/callback/route" + ".ts");
const saveRoute = await import("../app/api/manage/shared-secrets/[plugin]/route" + ".ts");
const testRoute = await import("../app/api/manage/shared-secrets/[plugin]/test/route" + ".ts");
const listRoute = await import("../app/api/manage/shared-secrets/route" + ".ts");
const proxyRoute = await import("../app/api/connection-proxy/[key]/[...path]/route" + ".ts");

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  process.chdir(prevCwd);
  rmSync(tmp, { recursive: true, force: true });
});

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'admin')").run(1, "admin@acme.test", "Admin");
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'member')").run(2, "sam@acme.test", "Sam");
for (const uid of [1, 2] as const) {
  insertApiKey({ id: `k${uid}`, userId: uid, name: "t", keyHash: hashApiKey(`fg_key${uid}`), keyPrefix: "fg_key" });
}
const jwt = {
  1: await createSessionToken(1, "admin@acme.test", "admin", "admin", []),
  2: await createSessionToken(2, "sam@acme.test", "member", "member", []),
};

function seedWorkspace(id: string, name: string, proxies: string[]) {
  const meta = JSON.stringify({
    sessions: {
      harnesses: [{ id: "claude-team" }],
      default: "claude-team",
      server: "marketing",
      allUsers: true,
      ...(proxies.length ? { proxies } : {}),
    },
  });
  db.prepare(`
    INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by)
    VALUES (?, ?, 'linked', '/home/acme-mkt/work', 'botley', 'ready', ?, 1)
    ON CONFLICT(id) DO UPDATE SET meta = excluded.meta
  `).run(id, name, meta);
}
seedWorkspace("ws-marketing", "Marketing", ["youtube"]);
seedWorkspace("ws-other", "Engineering", []);

const YT = "https://www.googleapis.com/auth/youtube.force-ssl";
const YTA = "https://www.googleapis.com/auth/yt-analytics.readonly";
const TEAM = "UCabcdefghijklmnopqrstuv";
const OTHER = "UCzyxwvutsrqponmlkjihgfe";
const VIDEO = "dQw4w9WgXcQ";
const FOREIGN = "fOreignVid1";
const FAKE = "http://127.0.0.1:9";

type Call = { url: string; method: string; auth: string | null; form: Record<string, string> | null; body: string | null };
let calls: Call[] = [];
let grant = { scope: `openid ${YT} ${YTA}`, email: "info@acme.test", refresh: "1//refresh-brand" as string | null };
let revokeStatus = 200;
let refreshCount = 0;
let userinfo: { status: number; verified: unknown } = { status: 200, verified: true };
let channel: { id: string; title: string } | null = { id: TEAM, title: "Acme Studio" };

const fakeYouTube = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const h = new Headers(init?.headers);
  const raw = init?.body ? Buffer.from(init.body as string | Uint8Array).toString("utf8") : null;
  const form = h.get("content-type")?.startsWith("application/x-www-form-urlencoded") && raw ? Object.fromEntries(new URLSearchParams(raw)) : null;
  calls.push({ url: url.toString(), method: init?.method ?? "GET", auth: h.get("authorization"), form, body: raw });
  const json = (v: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
    new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...extraHeaders } });
  if (url.pathname === "/token" && form?.grant_type === "authorization_code") {
    return json({ access_token: "ya29.from-code", expires_in: 3599, scope: grant.scope, token_type: "Bearer", ...(grant.refresh ? { refresh_token: grant.refresh } : {}) });
  }
  if (url.pathname === "/token" && form?.grant_type === "refresh_token") {
    refreshCount++;
    return form.refresh_token === "1//revoked" ? json({ error: "invalid_grant" }, 400) : json({ access_token: `ya29.refreshed-${refreshCount}`, expires_in: 3599 });
  }
  if (url.pathname === "/revoke") return new Response("", { status: revokeStatus });
  if (url.pathname === "/v1/userinfo") return json({ email: grant.email, email_verified: userinfo.verified }, userinfo.status);
  if (url.pathname === "/youtube/v3/channels" && url.searchParams.get("mine") === "true") {
    return json({ items: channel ? [{ id: channel.id, snippet: { title: channel.title } }] : [] });
  }
  if (url.pathname === "/youtube/v3/videos" && (init?.method ?? "GET") === "GET" && url.searchParams.get("id")) {
    const owner = url.searchParams.get("id") === FOREIGN ? OTHER : TEAM;
    return json({ items: [{ id: url.searchParams.get("id"), snippet: { channelId: owner } }] });
  }
  if (url.pathname === "/upload/youtube/v3/videos" && (init?.method ?? "GET") === "POST") {
    return json({ ok: true }, 200, { location: `${FAKE}/upload/youtube/v3/videos?uploadType=resumable&upload_id=up-123` });
  }
  if (url.pathname.startsWith("/youtube/v3/") || url.pathname.startsWith("/upload/youtube/v3/") || url.pathname.startsWith("/youtubeAnalytics/v2/")) {
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}) as typeof fetch;

const baseEnv = {
  YOUTUBE_CONNECTION_CLIENT_ID: "yt-client-123",
  YOUTUBE_CONNECTION_CLIENT_SECRET: "yt-shh",
  YOUTUBE_CONNECTION_FAKE_BASE: FAKE,
  YOUTUBE_CONNECTION_CHANNELS: TEAM,
};
let cfg = youtube.youtubeConfig(baseEnv)!;
let activeForm: unknown = youtube.youtubeSharedForm(cfg, fakeYouTube);
let activeProxy: unknown = youtube.youtubeWorkspaceProxy(cfg, fakeYouTube);
addFilter("settings:sharedSecrets", (list: unknown[]) => [...list, activeForm]);
addFilter("sessions:proxies", (list: unknown[]) => [...list, activeProxy]);

const browser = (uid: 1 | 2, url: string) => new Request(`https://agents.example.com${url}`, { headers: { authorization: `Bearer ${jwt[uid]}` } });
const apiKey = (uid: 1 | 2, url: string, method = "GET") => new Request(`https://agents.example.com${url}`, { method, headers: { authorization: `Bearer fg_key${uid}`, "content-type": "application/json" } });
const params = { params: Promise.resolve({ plugin: "youtube" }) };

async function connect(uid: 1 | 2 = 1): Promise<{ state: string; challenge: string; auth: URL }> {
  const res = await connectRoute.GET(browser(uid, "/api/manage/shared-secrets/youtube/connect"), params);
  assert.equal(res.status, 302);
  const auth = new URL(res.headers.get("location")!);
  return { state: auth.searchParams.get("state")!, challenge: auth.searchParams.get("code_challenge")!, auth };
}
const callback = (uid: 1 | 2, q: Record<string, string>) =>
  callbackRoute.GET(browser(uid, `/api/manage/shared-secrets/youtube/callback?${new URLSearchParams(q)}`), params);
const outcome = (res: Response) => {
  const loc = new URL(res.headers.get("location")!);
  return { result: loc.searchParams.get("result"), message: loc.searchParams.get("message"), hash: loc.hash };
};
const saved = () => (getSharedPluginSecret("youtube", "credentials") as { value: Record<string, string> } | null)?.value;

beforeEach(() => {
  calls = [];
  refreshCount = 0;
  revokeStatus = 200;
  userinfo = { status: 200, verified: true };
  channel = { id: TEAM, title: "Acme Studio" };
  grant = { scope: `openid ${YT} ${YTA}`, email: "info@acme.test", refresh: "1//refresh-brand" };
  cfg = youtube.youtubeConfig(baseEnv)!;
  activeForm = youtube.youtubeSharedForm(cfg, fakeYouTube);
  activeProxy = youtube.youtubeWorkspaceProxy(cfg, fakeYouTube);
  globalThis.fetch = fakeYouTube;
  for (const t of ["shared_plugin_secrets", "connection_oauth_states", "session_connection_keys", "connection_proxy_log"]) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
});

test("config: requires dedicated YOUTUBE_CONNECTION_CLIENT_ID/SECRET; parses access, channels, and maxVisibility", (t) => {
  t.mock.method(console, "warn", () => {});
  assert.equal(youtube.youtubeConfig({}), null);
  assert.equal(youtube.youtubeConfig({ GOOGLE_CLIENT_ID: "signin", GOOGLE_CLIENT_SECRET: "x" }), null);
  assert.equal(youtube.youtubeConfig({ GOOGLE_CONNECTION_CLIENT_ID: "drive", GOOGLE_CONNECTION_CLIENT_SECRET: "y" }), null);
  assert.equal(youtube.youtubeConfig(baseEnv)?.maxVisibility, "private");
  assert.equal(youtube.youtubeConfig({ ...baseEnv, YOUTUBE_CONNECTION_MAX_VISIBILITY: "unlisted" })?.maxVisibility, "unlisted");
  assert.equal(youtube.youtubeConfig({ ...baseEnv, YOUTUBE_CONNECTION_MAX_VISIBILITY: "bogus" })?.maxVisibility, "private");
  assert.deepEqual(youtube.parseYouTubeAccess(undefined), ["youtube", "youtube-analytics"]);
  assert.deepEqual(youtube.parseYouTubeAccess("youtube-analytics"), ["youtube-analytics"]);
  assert.deepEqual(youtube.parseYouTubeChannels(` ${TEAM}, nope ,${TEAM}`), [TEAM]);
  assert.equal(youtube.endpointsFor("https://evil.example.net").token, "https://oauth2.googleapis.com/token");
  assert.equal(youtube.endpointsFor(FAKE).data, `${FAKE}/youtube/v3`);
});

test("shared settings visibility: admin sees Connect YouTube, members see read-only status once connected, non-admins blocked from mutating", async () => {
  // Unconfigured: admin sees unconfigured form; member sees empty shared list.
  const adminUnconf = await (await listRoute.GET(apiKey(1, "/api/manage/shared-secrets"))).json();
  assert.deepEqual(adminUnconf.proxies, [{ id: "youtube", label: "YouTube" }]);
  const ytAdmin = adminUnconf.forms.find((f: { plugin: string }) => f.plugin === "youtube");
  assert.equal(ytAdmin.canManage, true);
  assert.equal(ytAdmin.connectLabel, "Connect YouTube");
  assert.equal(ytAdmin.sessionEnv, "AGENTS_YOUTUBE_API");
  assert.equal(ytAdmin.configured, false);
  assert.deepEqual(ytAdmin.workspaces, [{ id: "ws-marketing", name: "Marketing" }]);
  assert.ok(!JSON.stringify(adminUnconf).includes("yt-shh") && !JSON.stringify(adminUnconf).includes("yt-client-123"));

  const memberUnconf = await (await listRoute.GET(apiKey(2, "/api/manage/shared-secrets"))).json();
  assert.equal(memberUnconf.forms.some((f: { plugin: string }) => f.plugin === "youtube"), false);

  // Member cannot call connect, callback, PUT, DELETE, or test.
  assert.equal((await connectRoute.GET(browser(2, "/x"), params)).status, 403);
  assert.equal((await callbackRoute.GET(browser(2, "/x?state=a&code=b"), params)).status, 403);
  assert.equal((await saveRoute.PUT(apiKey(2, "/x", "PUT"), params)).status, 403);
  assert.equal((await saveRoute.DELETE(apiKey(2, "/x", "DELETE"), params)).status, 403);
  assert.equal((await testRoute.POST(apiKey(2, "/x", "POST"), params)).status, 403);

  // Once connected by admin: member sees read-only status card (summary + workspace name, no connectLabel/secret).
  setSharedPluginSecret("youtube", "credentials", {
    refreshToken: "1//refresh-brand",
    scopes: `openid ${YT} ${YTA}`,
    email: "info@acme.test",
    youtubeChannelId: TEAM,
    youtubeChannel: "Acme Studio",
  }, 1);
  const memberConf = await (await listRoute.GET(apiKey(2, "/api/manage/shared-secrets"))).json();
  assert.equal(memberConf.proxies, undefined);
  const ytMember = memberConf.forms.find((f: { plugin: string }) => f.plugin === "youtube");
  assert.equal(ytMember.canManage, false);
  assert.equal(ytMember.configured, true);
  assert.equal(ytMember.connectedBy, "admin@acme.test");
  assert.equal(ytMember.connectLabel, undefined);
  assert.equal(ytMember.testable, undefined);
  assert.match(ytMember.summary, /Acme Studio.*Max visibility: private/);
  assert.deepEqual(ytMember.workspaces, [{ id: "ws-marketing", name: "Marketing" }]);
});

test("admin OAuth connect, Brand Account channel pinning, Test connection, reconnect, Remove, and 7-day Testing hint", async () => {
  const first = await connect(1);
  assert.equal(first.auth.searchParams.get("redirect_uri"), "https://agents.example.com/api/manage/shared-secrets/youtube/callback");
  assert.equal(first.auth.searchParams.get("scope"), `openid email ${YT} ${YTA}`);
  assert.equal(first.auth.searchParams.get("code_challenge_method"), "S256");

  const firstOutcome = outcome(await callback(1, { state: first.state, code: "4/code" }));
  assert.equal(firstOutcome.result, "connected");
  assert.equal(firstOutcome.hash, "#settings");
  const exchange = calls.find((c) => c.form?.grant_type === "authorization_code")!;
  assert.equal(createHash("sha256").update(exchange.form!.code_verifier).digest("base64url"), first.challenge);
  assert.equal(saved()?.youtubeChannelId, TEAM);
  assert.equal(saved()?.youtubeChannel, "Acme Studio");
  assert.ok(saved()?.connectedAt);
  assert.deepEqual(await (await testRoute.POST(apiKey(1, "/x", "POST"), params)).json(), {
    ok: true,
    account: "info@acme.test · YouTube (Acme Studio), YouTube Analytics",
  });

  // Wrong channel in picker is refused and revoked; existing shared connection stays untouched.
  channel = { id: OTHER, title: "Personal Vlog" };
  grant = { scope: `openid ${YT} ${YTA}`, email: "admin@acme.test", refresh: "1//refresh-personal" };
  calls = [];
  const second = await connect(1);
  const wrong = outcome(await callback(1, { state: second.state, code: "4/code" }));
  assert.equal(wrong.result, "error");
  assert.match(wrong.message ?? "", /Personal Vlog.*YOUTUBE_CONNECTION_CHANNELS/);
  assert.ok(calls.some((c) => c.url.endsWith("/revoke") && c.form?.token === "1//refresh-personal"));
  assert.equal(saved()?.youtubeChannelId, TEAM);

  // Revoked/7-day-Testing invalid_grant surfaces actionable Testing-mode message on test/refresh.
  setSharedPluginSecret("youtube", "credentials", { refreshToken: "1//revoked", scopes: `openid ${YT}`, email: "info@acme.test", youtubeChannelId: TEAM }, 1);
  const tested = await (await testRoute.POST(apiKey(1, "/x", "POST"), params)).json();
  assert.equal(tested.ok, false);
  assert.match(tested.error, /Testing mode.*Production/);

  // Remove revokes at Google and deletes shared secret even if revoke fails.
  setSharedPluginSecret("youtube", "credentials", { refreshToken: "1//refresh-brand", scopes: `openid ${YT}`, email: "info@acme.test", youtubeChannelId: TEAM }, 1);
  revokeStatus = 503;
  const removed = await (await saveRoute.DELETE(apiKey(1, "/x", "DELETE"), params)).json();
  assert.equal(removed.configured, false);
  assert.match(removed.warning, /myaccount\.google\.com\/permissions/);
  assert.equal(saved(), undefined);
});

test("workspace proxy routing: opted-in workspace gets AGENTS_YOUTUBE_API for any allowed member; non-opted workspace gets nothing", () => {
  const mktEnv = conn.connectionProxyEnv("t-mkt", 2, {
    local: true,
    isolated: true,
    interactive: true,
    workspaceId: "ws-marketing",
    workspaceProxies: ["youtube"],
    proxies: [activeProxy as never],
  });
  assert.ok(mktEnv.AGENTS_YOUTUBE_API?.endsWith("/youtube"));

  const engEnv = conn.connectionProxyEnv("t-eng", 2, {
    local: true,
    isolated: true,
    interactive: true,
    workspaceId: "ws-other",
    workspaceProxies: [],
    proxies: [activeProxy as never],
  });
  assert.equal(engEnv.AGENTS_YOUTUBE_API, undefined);
});

test("sessions: draft uploads, visibility ceiling on insert & update, ownership checks, guardrails, and audit logging", async (t) => {
  const auditLogs: string[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => { auditLogs.push(args.map(String).join(" ")); });

  const env = conn.connectionProxyEnv("t-yt", 2, {
    local: true,
    isolated: true,
    interactive: true,
    workspaceId: "ws-marketing",
    workspaceProxies: ["youtube"],
    proxies: [activeProxy as never],
  });
  const key = env.AGENTS_YOUTUBE_API.split("/")[5];
  const call = (rest: string, init: { method?: string; body?: string; search?: string; type?: string; headers?: Record<string, string> } = {}) => {
    const req = new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/youtube/${rest}${init.search ?? ""}`, {
      method: init.method ?? "GET",
      headers: {
        "x-agents-loopback": STAMP,
        ...(init.body !== undefined ? { "content-type": init.type ?? "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      body: init.body,
    });
    return (proxyRoute as Record<string, (r: Request, c: unknown) => Promise<Response>>)[req.method](req, {
      params: Promise.resolve({ key, path: ["youtube", ...rest.split("/")] }),
    });
  };

  // Before an admin connects YouTube, the proxy refuses clearly.
  const unconfigured = await call("data/videos", { search: `?part=snippet&id=${VIDEO}` });
  assert.equal(unconfigured.status, 403);
  assert.match(await unconfigured.text(), /Ask an admin to connect it/);

  setSharedPluginSecret("youtube", "credentials", {
    refreshToken: "1//refresh-brand",
    scopes: `openid ${YT} ${YTA}`,
    email: "info@acme.test",
    youtubeChannelId: TEAM,
    youtubeChannel: "Acme Studio",
  }, 1);

  const snippet = JSON.stringify({ id: VIDEO, snippet: { title: "New title", description: "Intro", categoryId: "28", tags: ["demo"] } });
  const allowed: Array<[string, Parameters<typeof call>[1]]> = [
    ["data/videos", { search: `?part=snippet,status&id=${VIDEO}` }],
    ["data/videos", { method: "PUT", search: "?part=snippet", body: snippet }],
    ["data/videos", { method: "PUT", search: "?part=snippet,status", body: JSON.stringify({ id: VIDEO, snippet: { title: "Draft" }, status: { privacyStatus: "private" } }) }],
    ["data/playlists", { method: "POST", search: "?part=snippet,status", body: JSON.stringify({ snippet: { title: "Tutorials" }, status: { privacyStatus: "private" } }) }],
    ["data/playlistItems", { method: "POST", search: "?part=snippet", body: JSON.stringify({ snippet: { playlistId: "PL123", resourceId: { kind: "youtube#video", videoId: VIDEO } } }) }],
    ["data/commentThreads", { method: "POST", search: "?part=snippet", body: JSON.stringify({ snippet: { channelId: TEAM, videoId: VIDEO, topLevelComment: { snippet: { textOriginal: "Links" } } } }) }],
    ["upload/videos", { method: "POST", search: "?part=snippet,status&uploadType=resumable", body: JSON.stringify({ snippet: { title: "Launch" }, status: { privacyStatus: "private" } }) }],
    ["upload/videos", { method: "PUT", search: "?uploadType=resumable&upload_id=up-123", body: "MP4BYTES", type: "video/mp4", headers: { "content-range": "bytes 0-7/8" } }],
    ["upload/thumbnails/set", { method: "POST", search: `?videoId=${VIDEO}&uploadType=media`, body: "PNGBYTES", type: "image/png" }],
    ["upload/captions", { method: "PUT", search: "?part=snippet&uploadType=multipart", body: "--b\r\n...\r\n--b--", type: "multipart/related; boundary=b" }],
    ["analytics/reports", { search: "?ids=channel%3D%3DMINE&startDate=2026-11-01&endDate=2026-11-30&metrics=views" }],
  ];
  for (const [path, init] of allowed) {
    calls = [];
    const res = await call(path, init);
    assert.equal(res.status, 200, `${init?.method ?? "GET"} ${path}: ${res.status === 200 ? "" : await res.text()}`);
    if (path === "upload/videos" && init.method === "POST") {
      assert.match(res.headers.get("location") ?? "", /upload_id=up-123/);
    }
  }
  assert.ok(auditLogs.some((l) => l.includes("[youtube-audit]") && l.includes("user=sam@acme.test") && l.includes("POST upload/videos -> 200")));

  // Default maxVisibility is private: explicit public/unlisted/missing status/publishAt refused before hitting Google.
  const refused: Array<[string, Parameters<typeof call>[1], RegExp]> = [
    ["upload/videos", { method: "POST", search: "?part=snippet,status&uploadType=resumable", body: JSON.stringify({ snippet: { title: "x" } }) }, /privacyStatus explicitly/],
    ["upload/videos", { method: "POST", search: "?part=snippet,status&uploadType=resumable", body: JSON.stringify({ snippet: { title: "x" }, status: { privacyStatus: "unlisted" } }) }, /max visibility is "private"/],
    ["upload/videos", { method: "POST", search: "?part=snippet,status&uploadType=resumable", body: JSON.stringify({ snippet: { title: "x" }, status: { privacyStatus: "public" } }) }, /max visibility is "private"/],
    ["upload/videos", { method: "POST", search: "?part=snippet,status&uploadType=resumable", body: JSON.stringify({ snippet: { title: "x" }, status: { privacyStatus: "private", publishAt: "2026-12-25T00:00:00Z" } }) }, /publishAt.*requires max visibility "public"/],
    ["upload/videos", { method: "POST", search: "?part=snippet,status&uploadType=media", body: "MP4BYTES", type: "video/mp4" }, /uploadType=resumable/],
    ["upload/videos", { method: "PUT", search: "?uploadType=resumable", body: "MP4BYTES", type: "video/mp4" }, /upload_id/],
    ["data/videos", { method: "PUT", search: "?part=status", body: JSON.stringify({ id: VIDEO, status: { privacyStatus: "public" } }) }, /max visibility is "private"/],
    ["data/videos", { method: "PUT", search: "?part=status", body: JSON.stringify({ id: VIDEO }) }, /privacyStatus explicitly/],
    ["data/videos", { method: "DELETE", search: `?id=${VIDEO}` }, /can't delete/],
    ["data/channels", { method: "PUT", search: "?part=brandingSettings", body: "{}" }, /Allowed writes/],
    ["upload/channelBanners/insert", { method: "POST", body: "x", type: "image/png" }, /Allowed upload endpoints/],
    ["analytics/reports", { search: "?ids=contentOwner%3D%3Dx&metrics=views" }, /channel==MINE/],
  ];
  for (const [path, init, why] of refused) {
    calls = [];
    const res = await call(path, init);
    const text = await res.text();
    assert.equal(res.status, 403, `${init?.method ?? "GET"} ${path} → ${res.status}: ${text}`);
    assert.match(text, why, `${path}: ${text}`);
    assert.equal(calls.length, 0, `${path} never reached Google`);
  }

  // Foreign video ownership check blocks both PUT videos and POST commentThreads.
  calls = [];
  const foreignPut = await call("data/videos", { method: "PUT", search: "?part=snippet", body: JSON.stringify({ id: FOREIGN, snippet: { title: "Hijack" } }) });
  assert.equal(foreignPut.status, 403);
  assert.match(await foreignPut.text(), /connected channel's own videos/);
  assert.deepEqual(calls.map((c) => c.method), ["GET"]);

  calls = [];
  const foreignComment = await call("data/commentThreads", { method: "POST", search: "?part=snippet", body: JSON.stringify({ snippet: { videoId: FOREIGN, topLevelComment: { snippet: { textOriginal: "Hi" } } } }) });
  assert.equal(foreignComment.status, 403);
  assert.deepEqual(calls.map((c) => c.method), ["GET"]);

  // Raising ceiling to public allows public uploads and scheduled publishAt.
  assert.equal(
    youtube.checkYouTubeRequest(
      {
        method: "POST",
        service: "upload",
        path: "videos",
        search: "?part=snippet,status&uploadType=resumable",
        contentType: "application/json",
        body: Buffer.from(JSON.stringify({ snippet: { title: "Scheduled" }, status: { privacyStatus: "private", publishAt: "2026-12-25T00:00:00Z" } })),
        values: { scopes: YT, youtubeChannelId: TEAM },
      },
      ["youtube"],
      [TEAM],
      "public",
    ),
    null,
  );
});

test("switched off (flag or client gone): offers remove-only on settings:sharedSecrets and omits sessions:proxies", () => {
  const env = { ...process.env };
  const shared = () => (applyFilters("settings:sharedSecrets", []) as Array<{ plugin: string; connect?: unknown; removeOnly?: boolean }>).filter((f) => f.plugin === "youtube").slice(1);
  const proxies = () => (applyFilters("sessions:proxies", []) as Array<{ id: string }>).filter((p) => p.id === "youtube").slice(1);
  try {
    Object.assign(process.env, { YOUTUBE_CONNECTION_CLIENT_ID: "c", YOUTUBE_CONNECTION_CLIENT_SECRET: "s" });
    youtube.default.register(addFilter);
    delete process.env.YOUTUBE_CONNECTION_CLIENT_ID;
    youtube.default.register(addFilter);
    assert.deepEqual(shared().map((f) => (f.removeOnly ? "remove-only" : f.connect ? "connect" : "?")), ["connect", "remove-only"]);
    assert.equal(proxies().length, 1);
    process.env.STRANGER_AGENTS_FEATURES = "sessions";
    assert.deepEqual(shared().map((f) => (f.removeOnly ? "remove-only" : "connect")), ["remove-only", "remove-only"]);
    assert.equal(proxies().length, 1);
  } finally {
    process.env = env;
  }
});
