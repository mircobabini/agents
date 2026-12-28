// Bearer-token API auth (lib/api-auth.ts) and thread ownership checks (lib/thread-auth.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT } from "jose";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as ThreadAuthModule from "../lib/thread-auth";
import type * as AuthModule from "../lib/auth";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "api-auth-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-api-auth-0123456789abcdef";
register("../scripts/test-ts-loader.mjs", import.meta.url);
// lib/auth.ts imports the extensionless `next/headers`, which Node's ESM resolver can't find on its own.
register(
  "data:text/javascript," +
    encodeURIComponent(
      'export const resolve = (s, c, next) => next(s === "next/headers" ? "next/headers.js" : s, c);',
    ),
);

const { getApiSession, generateApiKey, hashApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { requireThreadAccess }: typeof ThreadAuthModule = await import("../lib/thread-auth" + ".ts");
const { createSessionToken }: typeof AuthModule = await import("../lib/auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare(
  "INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)",
).run(1, "owner@example.com", "Owner", "member", "team", '["publish","shell"]');
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(
  2, "admin@example.com", "Admin", "admin", "admin",
);
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(
  3, "botley@example.com", "Botley", "member", "chat",
);
db.prepare(
  "INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)",
).run(4, "garbled@example.com", "Garbled", "member", "chat", "not json");

const ownerKey = generateApiKey(1, "cli").rawKey;
const adminKey = generateApiKey(2, "cli").rawKey;
const otherKey = generateApiKey(3, "cli").rawKey;
const workerKey = generateApiKey(1, "worker", ["jobs:worker"]).rawKey;
const legacyLabelKey = generateApiKey(1, "legacy", ["admin"]).rawKey;
const garbledKey = generateApiKey(4, "cli").rawKey;

const bearer = (token: string) =>
  new Request("http://example.com/api/x", { headers: { Authorization: `Bearer ${token}` } });
const lastUsed = (raw: string) =>
  (db.prepare("SELECT last_used_at FROM api_keys WHERE key_hash = ?").get(hashApiKey(raw)) as {
    last_used_at: string | null;
  }).last_used_at;

test("generateApiKey stores only the SHA-256 hash and a short display prefix", () => {
  const { rawKey, record } = generateApiKey(3, "probe");
  assert.match(rawKey, /^fg_[0-9a-f]{64}$/);
  assert.equal(record.key_prefix, rawKey.slice(0, 10));
  assert.equal(record.key_hash, hashApiKey(rawKey));
  assert.notEqual(record.key_hash, rawKey);
  const leaked = db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE key_hash = ? OR key_prefix = ?").get(rawKey, rawKey) as { n: number };
  assert.equal(leaked.n, 0);
  assert.notEqual(generateApiKey(3, "probe").rawKey, rawKey);
});

test("a valid API key resolves to its owner's session and records last use", async () => {
  assert.equal(lastUsed(ownerKey), null);
  const session = await getApiSession(bearer(ownerKey));
  assert.deepEqual(session, {
    userId: 1,
    email: "owner@example.com",
    name: "Owner",
    role: "member",
    toolProfile: "team",
    capabilities: ["publish", "shell"],
    authMethod: "api-key",
    scopes: [],
    apiKeyId: (db.prepare("SELECT id FROM api_keys WHERE key_hash = ?").get(hashApiKey(ownerKey)) as { id: string }).id,
  });
  assert.ok(lastUsed(ownerKey));
});

test("surrounding whitespace in the bearer token is ignored", async () => {
  const session = await getApiSession(bearer(`  ${ownerKey}  `));
  assert.equal(session?.userId, 1);
});

test("malformed capabilities on the user row become an empty list instead of throwing", async () => {
  const session = await getApiSession(bearer(garbledKey));
  assert.equal(session?.userId, 4);
  assert.deepEqual(session?.capabilities, []);
});

test("unknown, truncated, or non-key bearer tokens are rejected", async () => {
  for (const token of [`fg_${"0".repeat(64)}`, ownerKey.slice(0, -1), ownerKey.toUpperCase(), "sk-acme", "fg_", "a.b.c"]) {
    assert.equal(await getApiSession(bearer(token)), null, `token ${JSON.stringify(token)}`);
  }
});

test("a scoped worker key only authenticates on routes that grant its scope", async () => {
  assert.equal(await getApiSession(bearer(workerKey)), null);
  assert.equal(await getApiSession(bearer(workerKey), { scope: "jobs" }), null);
  assert.equal(lastUsed(workerKey), null, "a rejected key is not marked used");

  const session = await getApiSession(bearer(workerKey), { scope: "jobs:worker", requireScope: true });
  assert.equal(session?.userId, 1);
  assert.deepEqual(session?.scopes, ["jobs:worker"]);
  assert.ok(lastUsed(workerKey));
});

test("requireScope rejects unscoped keys; unenforced legacy scope labels keep full access", async () => {
  assert.equal(await getApiSession(bearer(ownerKey), { scope: "jobs:worker", requireScope: true }), null);
  assert.equal((await getApiSession(bearer(ownerKey), { scope: "jobs:worker" }))?.userId, 1);

  const legacy = await getApiSession(bearer(legacyLabelKey));
  assert.equal(legacy?.userId, 1);
  assert.deepEqual(legacy?.scopes, ["admin"]);
  assert.equal(await getApiSession(bearer(legacyLabelKey), { scope: "jobs", requireScope: true }), null);
});

test("requireScope rejects requests with no bearer token without consulting the cookie", async () => {
  assert.equal(await getApiSession(new Request("http://example.com/api/x"), { requireScope: true }), null);
  assert.equal(await getApiSession(undefined, { requireScope: true }), null);
});

test("a session JWT works as a bearer token, but never on scope-required routes", async () => {
  const jwt = await createSessionToken(1, "owner@example.com", "member", "team", ["publish"], "Owner");
  const session = await getApiSession(bearer(jwt));
  assert.equal(session?.userId, 1);
  assert.equal(session?.authMethod, "cookie");
  assert.deepEqual(session?.capabilities, ["publish"]);
  assert.equal(await getApiSession(bearer(jwt), { scope: "jobs:worker", requireScope: true }), null);
});

test("bearer JWTs are rejected when faked, tampered, or for a user whose email no longer matches", async () => {
  const fakeToken = await new SignJWT({ userId: 2, email: "admin@example.com", role: "admin" })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode("agents-jwt-secret-change-in-prod"));
  assert.equal(await getApiSession(bearer(fakeToken)), null);

  const real = await createSessionToken(1, "owner@example.com", "member", "team", []);
  const [h, , s] = real.split(".");
  const elevated = Buffer.from(JSON.stringify({ userId: 1, email: "owner@example.com", role: "admin" })).toString("base64url");
  assert.equal(await getApiSession(bearer(`${h}.${elevated}.${s}`)), null);

  const stale = await createSessionToken(3, "someone-else@example.com", "member", "chat", []);
  assert.equal(await getApiSession(bearer(stale)), null);
  const ghost = await createSessionToken(99, "ghost@example.com", "admin", "admin", []);
  assert.equal(await getApiSession(bearer(ghost)), null);
});

test("expired session JWTs are rejected", async () => {
  const expired = await new SignJWT({ userId: 1, email: "owner@example.com", role: "member" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
    .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
    .sign(new TextEncoder().encode(process.env.STRANGER_AGENTS_JWT_SECRET));
  assert.equal(await getApiSession(bearer(expired)), null);
});

createThread({ id: "t-private", userId: 1, title: "private" });
createThread({ id: "t-shared", userId: 1, title: "shared" });
db.prepare("UPDATE threads SET shared = 1 WHERE id = ?").run("t-shared");

async function access(threadId: string, key: string, requireOwner = false) {
  const result = await requireThreadAccess(threadId, requireOwner, bearer(key));
  if (result.ok) return { ok: true as const, isOwner: result.isOwner, isAdmin: result.isAdmin, canWrite: result.canWrite };
  return { ok: false as const, status: result.response.status, body: await result.response.json() };
}

test("thread access: unauthenticated callers get 401 before the thread is looked up", async () => {
  assert.deepEqual(await access("t-private", "fg_nope"), { ok: false, status: 401, body: { error: "Not authenticated" } });
  assert.deepEqual(await access("t-missing", "fg_nope"), { ok: false, status: 401, body: { error: "Not authenticated" } });
});

test("thread access: a missing thread is 404 for an authenticated caller", async () => {
  assert.deepEqual(await access("t-missing", ownerKey), { ok: false, status: 404, body: { error: "Not found" } });
});

test("thread access: the owner can read and write, including owner-only routes", async () => {
  const expected = { ok: true, isOwner: true, isAdmin: false, canWrite: true };
  assert.deepEqual(await access("t-private", ownerKey), expected);
  assert.deepEqual(await access("t-private", ownerKey, true), expected);
});

test("thread access: an admin can read any thread but never write or pass owner-only checks", async () => {
  assert.deepEqual(await access("t-private", adminKey), { ok: true, isOwner: false, isAdmin: true, canWrite: false });
  assert.equal((await access("t-private", adminKey, true)).status, 403);
});

test("thread access: another member is forbidden from private threads", async () => {
  assert.deepEqual(await access("t-private", otherKey), { ok: false, status: 403, body: { error: "Forbidden" } });
});

test("thread access: a shared thread is read-only for other members and still closed to owner-only routes", async () => {
  assert.deepEqual(await access("t-shared", otherKey), { ok: true, isOwner: false, isAdmin: false, canWrite: false });
  assert.equal((await access("t-shared", otherKey, true)).status, 403);
});

test("thread access: a scoped worker key cannot reach thread routes even for its owner's threads", async () => {
  assert.equal((await access("t-private", workerKey)).status, 401);
});

test("thread access: an id that isn't a plain id is never a chat, even for a legacy row", async () => {
  // Routes build upload folders from this id; a row with a path-like id must not get through.
  for (const id of ["..", "%2e%2e", "../t-private"]) {
    db.prepare("INSERT INTO threads (id, user_id, title) VALUES (?, 1, 'legacy')").run(id);
    assert.deepEqual(await access(id, ownerKey), { ok: false, status: 404, body: { error: "Not found" } }, id);
  }
});
