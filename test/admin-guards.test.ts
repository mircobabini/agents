// Admin role + capability helpers (lib/admin.ts) and the sessions admin guard (lib/sessions/guard.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as AdminModule from "../lib/admin";
import type * as GuardModule from "../lib/sessions/guard";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as AppConfigModule from "../config/app";

const dataDir = mkdtempSync(join(tmpdir(), "admin-guards-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-admin-guards-0123456789";
process.env.STRANGER_AGENTS_ADMIN_EMAILS = " Boss@Example.com , ,ops@example.com";
process.env.STRANGER_AGENTS_FEEDS_MANAGERS = "curator@example.com,BOSS@example.com";
process.env.AUTH_MODE = "magic-link";
delete process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY;
register("../scripts/test-ts-loader.mjs", import.meta.url);
// lib/auth.ts imports the extensionless `next/headers`, which Node's ESM resolver can't find on its own.
register(
  "data:text/javascript," +
    encodeURIComponent(
      'export const resolve = (s, c, next) => next(s === "next/headers" ? "next/headers.js" : s, c);',
    ),
);

const admin: typeof AdminModule = await import("../lib/admin" + ".ts");
const { requireSessionsAdmin, sessionErrorResponse, requireOwnedSessionThread }: typeof GuardModule =
  await import("../lib/sessions/guard" + ".ts");
const { SessionError } = await import("../lib/sessions/service" + ".ts");
const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { appConfig }: typeof AppConfigModule = await import("../config/app" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
const addUser = (id: number, email: string, role: string, capabilities: string | null = null) =>
  db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, email, email.split("@")[0], role, "chat", capabilities ?? "[]");
addUser(1, "boss@example.com", "member");
addUser(2, "curator@example.com", "member", '["publish"]');
addUser(3, "botley@example.com", "member");
addUser(4, "admin@example.com", "admin");
addUser(5, "demoted@example.com", "admin");
addUser(6, "garbled@example.com", "member", "{not json");
addUser(7, "Ops@Example.com", "member");

const roleOf = (email: string) =>
  (db.prepare("SELECT role FROM users WHERE email = ?").get(email) as { role: string }).role;
const capsColumn = (email: string) =>
  (db.prepare("SELECT capabilities FROM users WHERE email = ?").get(email) as { capabilities: string }).capabilities;
const body = async (res: Response) => ({ status: res.status, json: await res.json() });

// ─── lib/admin.ts ───

test("ensureAdminRole promotes env-listed emails (env list trimmed + lowercased) and persists it", () => {
  assert.equal(admin.ensureAdminRole("boss@example.com"), "admin");
  assert.equal(roleOf("boss@example.com"), "admin");
  // Callers pass the stored email; a mixed-case stored address still matches the env list.
  assert.equal(admin.ensureAdminRole("Ops@Example.com"), "admin");
  assert.equal(roleOf("Ops@Example.com"), "admin");
});

test("ensureAdminRole returns the stored role for unlisted users without changing it", () => {
  assert.equal(admin.ensureAdminRole("botley@example.com"), "member");
  assert.equal(roleOf("botley@example.com"), "member");
  // Not listed in env, but an admin in the DB: the env list only adds admins, it never demotes.
  assert.equal(admin.ensureAdminRole("demoted@example.com"), "admin");
  assert.equal(roleOf("demoted@example.com"), "admin");
});

test("ensureAdminRole falls back to member for an unknown user", () => {
  assert.equal(admin.ensureAdminRole("nobody@example.com"), "member");
});

test("ensureAdminRole ignores blank entries in the env list", () => {
  assert.equal(admin.ensureAdminRole(""), "member");
});

test("requireAdminResponse: 401 without a session, 403 for non-admins, null for admins", async () => {
  assert.deepEqual(await body(admin.requireAdminResponse(null)!), { status: 401, json: { error: "Not authenticated" } });
  assert.deepEqual(await body(admin.requireAdminResponse({ role: "member" })!), {
    status: 403,
    json: { error: "Admin access required" },
  });
  assert.equal((admin.requireAdminResponse({ role: "Admin" }) as Response).status, 403, "role match is exact");
  assert.equal(admin.requireAdminResponse({ role: "admin" }), null);
});

test("profileRequiresAdmin is true only for the admin tool profile", () => {
  assert.equal(admin.profileRequiresAdmin("admin"), true);
  for (const p of ["team", "chat", "owner", "", "ADMIN"]) assert.equal(admin.profileRequiresAdmin(p), false, p);
});

test("parseCapabilities tolerates null, malformed JSON, non-arrays and non-string entries", () => {
  assert.deepEqual(admin.parseCapabilities(null), []);
  assert.deepEqual(admin.parseCapabilities(undefined), []);
  assert.deepEqual(admin.parseCapabilities(""), []);
  assert.deepEqual(admin.parseCapabilities("{not json"), []);
  assert.deepEqual(admin.parseCapabilities('{"manage_feeds":true}'), []);
  assert.deepEqual(admin.parseCapabilities('"manage_feeds"'), []);
  assert.deepEqual(admin.parseCapabilities('["manage_feeds", 1, null, {"x":1}, "publish"]'), ["manage_feeds", "publish"]);
});

test("getUserCapabilities reads the column and returns [] for unknown or garbled users", () => {
  assert.deepEqual(admin.getUserCapabilities("curator@example.com"), ["publish"]);
  assert.deepEqual(admin.getUserCapabilities("garbled@example.com"), []);
  assert.deepEqual(admin.getUserCapabilities("nobody@example.com"), []);
});

test("ensureCapabilities adds env grants without dropping caps already on the row", () => {
  assert.deepEqual(admin.ensureCapabilities("curator@example.com"), ["publish", "manage_feeds"]);
  assert.deepEqual(JSON.parse(capsColumn("curator@example.com")), ["publish", "manage_feeds"]);
  // Idempotent: a second login doesn't duplicate the grant.
  assert.deepEqual(admin.ensureCapabilities("curator@example.com"), ["publish", "manage_feeds"]);
  assert.deepEqual(JSON.parse(capsColumn("curator@example.com")), ["publish", "manage_feeds"]);
});

test("ensureCapabilities matches the env list case-insensitively", () => {
  // The env list has BOSS@example.com; the stored address is lowercase.
  assert.deepEqual(admin.ensureCapabilities("boss@example.com"), ["manage_feeds"]);
  assert.deepEqual(JSON.parse(capsColumn("boss@example.com")), ["manage_feeds"]);
});

test("ensureCapabilities leaves unlisted users untouched", () => {
  assert.deepEqual(admin.ensureCapabilities("botley@example.com"), []);
  assert.equal(capsColumn("botley@example.com"), "[]");
  assert.deepEqual(admin.ensureCapabilities("garbled@example.com"), []);
  assert.equal(capsColumn("garbled@example.com"), "{not json", "garbled column is not rewritten when nothing is granted");
});

test("requireCapability: 401 without a session, admins always pass, others need the exact cap", async () => {
  assert.equal(admin.requireCapability(null, "manage_feeds")!.status, 401);
  assert.equal(admin.requireCapability({ role: "admin" }, "manage_feeds"), null);
  assert.equal(admin.requireCapability({ role: "admin", capabilities: [] }, "anything"), null);
  assert.equal(admin.requireCapability({ role: "member", capabilities: ["manage_feeds"] }, "manage_feeds"), null);
  assert.deepEqual(await body(admin.requireCapability({ role: "member", capabilities: ["publish"] }, "manage_feeds")!), {
    status: 403,
    json: { error: "Forbidden" },
  });
  assert.equal(admin.requireCapability({ role: "member" }, "manage_feeds")!.status, 403, "missing caps array denies");
  assert.equal(admin.requireCapability({ role: "member", capabilities: ["manage"] }, "manage_feeds")!.status, 403);
});

// ─── lib/sessions/guard.ts ───

const adminKey = generateApiKey(4, "cli").rawKey;
const memberKey = generateApiKey(3, "cli").rawKey;
const scopedAdminKey = generateApiKey(4, "worker", ["jobs:worker"]).rawKey;
const bearer = (token: string) =>
  new Request("http://example.com/api/sessions", { headers: { Authorization: `Bearer ${token}` } });

function setEnv(vars: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  setEnv(vars);
  return fn().finally(() => setEnv(prev));
}

test("requireSessionsAdmin 404s when the sessions flag is off, even for admins", async () => {
  await withEnv({ STRANGER_AGENTS_FEATURES: "-sessions" }, async () => {
    const res = await requireSessionsAdmin(bearer(adminKey));
    assert.ok(res instanceof Response);
    assert.deepEqual(await body(res), { status: 404, json: { error: "Not found" } });
  });
});

test("requireSessionsAdmin: 401 for an unknown key, 403 for members, userId for admins", async () => {
  await withEnv({ STRANGER_AGENTS_FEATURES: "sessions" }, async () => {
    const bad = await requireSessionsAdmin(bearer("sk-not-a-real-key"));
    assert.equal((bad as Response).status, 401);
    const member = await requireSessionsAdmin(bearer(memberKey));
    assert.deepEqual(await body(member as Response), { status: 403, json: { error: "Admins only" } });
    assert.deepEqual(await requireSessionsAdmin(bearer(adminKey)), { userId: 4 });
  });
});

test("requireSessionsAdmin rejects an admin key whose scopes don't allow the route", async () => {
  await withEnv({ STRANGER_AGENTS_FEATURES: "sessions" }, async () => {
    const res = await requireSessionsAdmin(bearer(scopedAdminKey));
    assert.equal((res as Response).status, 401);
  });
});

test("requireSessionsAdmin refuses email-only auth unless the install explicitly opts in", async () => {
  // appConfig is typed readonly; the guard reads auth.mode per request.
  const auth = appConfig.auth as { mode: string };
  const prevMode = auth.mode;
  auth.mode = "email-only";
  try {
    await withEnv({ STRANGER_AGENTS_FEATURES: "sessions", STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY: undefined }, async () => {
      const res = await requireSessionsAdmin(bearer(adminKey));
      assert.equal((res as Response).status, 403);
      assert.match((await (res as Response).json()).error, /real sign-in/);
    });
    await withEnv({ STRANGER_AGENTS_FEATURES: "sessions", STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY: "true" }, async () => {
      assert.equal(((await requireSessionsAdmin(bearer(adminKey))) as Response).status, 403, "only the literal '1' opts in");
    });
    await withEnv({ STRANGER_AGENTS_FEATURES: "sessions", STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY: "1" }, async () => {
      assert.deepEqual(await requireSessionsAdmin(bearer(adminKey)), { userId: 4 });
    });
  } finally {
    auth.mode = prevMode;
  }
});

test("requireOwnedSessionThread returns the id only for the caller's own thread", async () => {
  const mine = createThread({ userId: 4, title: "acme session" });
  const theirs = createThread({ userId: 3, title: "botley chat" });
  const params = (threadId: string) => Promise.resolve({ threadId });
  await withEnv({ STRANGER_AGENTS_FEATURES: "sessions" }, async () => {
    assert.equal(await requireOwnedSessionThread(bearer(adminKey), params(mine.id)), mine.id);
    const other = await requireOwnedSessionThread(bearer(adminKey), params(theirs.id));
    assert.deepEqual(await body(other as Response), { status: 404, json: { error: "Not found" } });
    const missing = await requireOwnedSessionThread(bearer(adminKey), params("no-such-thread"));
    assert.equal((missing as Response).status, 404);
    const member = await requireOwnedSessionThread(bearer(memberKey), params(theirs.id));
    assert.equal((member as Response).status, 404, "unowned thread returns 404 for non-admins");
  });
});

test("sessionErrorResponse passes SessionError status, code, check and pane id through", async () => {
  const err = Object.assign(new SessionError("Pane is busy", 409, "busy"), { check: { dirty: true }, paneId: "p-7" });
  assert.deepEqual(await body(sessionErrorResponse(err)), {
    status: 409,
    json: { error: "Pane is busy", code: "busy", check: { dirty: true }, pane_id: "p-7" },
  });
  assert.deepEqual(await body(sessionErrorResponse(new SessionError("Bad input"))), {
    status: 400,
    json: { error: "Bad input", code: "session_error" },
  });
});

test("sessionErrorResponse hides the message of unexpected errors behind a generic 500", async (t) => {
  t.mock.method(console, "error", () => {});
  const res = sessionErrorResponse(new Error("ENOENT: /srv/acme/secret/path"));
  const { status, json } = await body(res);
  assert.equal(status, 500);
  assert.doesNotMatch(JSON.stringify(json), /srv|secret|ENOENT/);
  assert.equal((await body(sessionErrorResponse("plain string"))).status, 500);
});
