// The feeds:reading-list API key scope: it opens /api/feeds/reading-list and nothing else.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "reading-list-scope-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-reading-list-0123456789abcdef";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const readingListRoute = await import("../app/api/feeds/reading-list/route" + ".ts");
const inboxRoute = await import("../app/api/inbox/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(1, "bot@example.com", "Bot", "admin", "team");

const feedsKey = generateApiKey(1, "share-bot", ["feeds:reading-list"]).rawKey;
const workerKey = generateApiKey(1, "worker", ["jobs:worker"]).rawKey;
const unscopedKey = generateApiKey(1, "cli").rawKey;

const req = (path: string, key: string, init: RequestInit = {}) =>
  new Request(`http://example.com${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${key}` } });

test("reading-list routes accept feeds:reading-list and unscoped keys, refuse other scoped keys", async () => {
  // Past auth, a missing ?agent is a 400; a refused key is a 401.
  for (const key of [feedsKey, unscopedKey]) {
    assert.equal((await readingListRoute.GET(req("/api/feeds/reading-list", key))).status, 400);
    const post = await readingListRoute.POST(req("/api/feeds/reading-list", key, { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } }));
    assert.equal(post.status, 400);
  }
  assert.equal((await readingListRoute.GET(req("/api/feeds/reading-list", workerKey))).status, 401);
});

test("a feeds:reading-list key can't reach other routes", async () => {
  assert.equal((await inboxRoute.GET(req("/api/inbox", feedsKey))).status, 401);
});
