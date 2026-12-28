// Read-only Feeds access for team members (lib/feeds-auth.ts + /api/feeds/* routes).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feeds-team-read-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-feeds-team-read-0123456789";
process.env.GOOGLE_ALLOWED_DOMAINS = "acme.example";
process.env.AUTH_MODE = "google";

register("../scripts/test-ts-loader.mjs", import.meta.url);
register(
  "data:text/javascript," +
    encodeURIComponent(
      'export const resolve = (s, c, next) => next(s === "next/headers" ? "next/headers.js" : s, c);',
    ),
);

const feedsAuth = await import("../lib/feeds-auth" + ".ts");
const { listAgents } = await import("../lib/agents" + ".ts");
const { generateApiKey } = await import("../lib/api-auth" + ".ts");
const { getDb } = await import("../lib/db" + ".ts");

const agentsListRoute = await import("../app/api/feeds/agents-list/route" + ".ts");
const batchRoute = await import("../app/api/feeds/batch/route" + ".ts");
const feedsRoute = await import("../app/api/feeds/route" + ".ts");
const itemsRoute = await import("../app/api/feeds/items/route" + ".ts");
const itemDetailRoute = await import("../app/api/feeds/items/[id]/route" + ".ts");
const byUrlRoute = await import("../app/api/feeds/items/by-url/route" + ".ts");
const notesRoute = await import("../app/api/feeds/notes/route" + ".ts");
const readsRoute = await import("../app/api/feeds/reads/route" + ".ts");
const featuresRoute = await import("../app/api/feeds/features/route" + ".ts");
const ogImageRoute = await import("../app/api/feeds/og-image/route" + ".ts");
const statsRoute = await import("../app/api/feeds/stats/route" + ".ts");
const acrossRoute = await import("../app/api/feeds/items-across-agents/route" + ".ts");
const readingListRoute = await import("../app/api/feeds/reading-list/route" + ".ts");
const syncAgentsRoute = await import("../app/api/feeds/sync-agents/route" + ".ts");
const refreshRoute = await import("../app/api/feeds/refresh/route" + ".ts");
const processRoute = await import("../app/api/feeds/process/route" + ".ts");
const runRoute = await import("../app/api/feeds/run/route" + ".ts");
const researchRoute = await import("../app/api/feeds/research/route" + ".ts");
const refreshInterestsRoute = await import("../app/api/feeds/refresh-interests/route" + ".ts");
const readUrlRoute = await import("../app/api/feeds/read-url/route" + ".ts");
const weeklyDigestRoute = await import("../app/api/feeds/weekly-digest/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();

// Users: admin (1), team member (2), feed manager (3), invited outsider (4), invited outsider with manage_feeds (5)
const insertUser = db.prepare(
  "INSERT INTO users (id, email, name, role, tool_profile, invited, capabilities) VALUES (?, ?, ?, ?, ?, ?, ?)",
);
insertUser.run(1, "alice@acme.example", "Alice", "admin", "admin", 0, "[]");
insertUser.run(2, "sam@acme.example", "Sam", "member", "team", 0, "[]");
insertUser.run(3, "curator@acme.example", "Curator", "member", "team", 0, '["manage_feeds"]');
insertUser.run(4, "guest@external.example", "Guest", "member", "chat", 1, "[]");
insertUser.run(5, "guest-mgr@external.example", "Guest Manager", "member", "chat", 1, '["manage_feeds"]');

const adminKey = generateApiKey(1, "admin").rawKey;
const memberKey = generateApiKey(2, "member").rawKey;
const managerKey = generateApiKey(3, "manager").rawKey;
const invitedKey = generateApiKey(4, "invited").rawKey;
const invitedMgrKey = generateApiKey(5, "invited-mgr").rawKey;

// Agents: shared active (botley), admin-owned private (secret), member-owned private (sam-bot),
// shared-with-member private (shared-priv), inactive shared (archived)
const insertAgent = db.prepare(
  "INSERT INTO agents (slug, name, scope, owner_id, feeds_enabled, active, shared_with) VALUES (?, ?, ?, ?, ?, ?, ?)",
);
insertAgent.run("botley", "Botley", "shared", null, 1, 1, null);
insertAgent.run("secret", "Secret", "user", 1, 1, 1, null);
insertAgent.run("sam-bot", "Sam Bot", "user", 2, 1, 1, null);
insertAgent.run("shared-priv", "Shared Priv", "user", 1, 1, 1, "[2]");
insertAgent.run("archived", "Archived", "shared", null, 1, 0, null);

// Feeds + items: feed 1 subscribed by botley, feed 2 subscribed only by secret
db.prepare("INSERT INTO feeds (id, url, title) VALUES (1, 'https://example.com/botley.xml', 'Botley Feed')").run();
db.prepare("INSERT INTO feeds (id, url, title) VALUES (2, 'https://example.com/secret.xml', 'Secret Feed')").run();
db.prepare("INSERT INTO agent_feeds (agent_slug, feed_id, enabled, mode) VALUES ('botley', 1, 1, 'read')").run();
db.prepare("INSERT INTO agent_feeds (agent_slug, feed_id, enabled, mode) VALUES ('secret', 2, 1, 'read')").run();
db.prepare(
  "INSERT INTO feed_items (id, feed_id, guid, url, url_norm, title, published_at, content_text) VALUES (101, 1, 'g1', 'https://example.com/post-1', 'https://example.com/post-1', 'Public Post', '2026-12-15T10:00:00Z', 'Body 1')",
).run();
db.prepare(
  "INSERT INTO feed_items (id, feed_id, guid, url, url_norm, title, published_at, content_text) VALUES (202, 2, 'g2', 'https://example.com/secret-post', 'https://example.com/secret-post', 'Secret Post', '2026-12-15T10:00:00Z', 'Body 2')",
).run();
db.prepare(
  "INSERT INTO agent_reads (agent_slug, feed_item_id, read_mode, interest_score, brief) VALUES ('botley', 101, 'read', 8.5, 'Great post')",
).run();
db.prepare(
  "INSERT INTO agent_notes (agent_slug, feed_item_id, type, content) VALUES ('botley', 101, 'summary', 'Summary text')",
).run();

function authedReq(url: string, key: string | null, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (key) headers.set("Authorization", `Bearer ${key}`);
  return new Request(url, { ...init, headers });
}

test("lib/feeds-auth helpers enforce manage, read, and agent-scope rules", () => {
  assert.equal(feedsAuth.canManageFeeds(null), false);
  assert.equal(feedsAuth.canReadFeeds(null), false);
  assert.equal(feedsAuth.requireFeedsRead(null)?.status, 401);

  const admin = { userId: 1, role: "admin", capabilities: [] };
  const member = { userId: 2, role: "member", capabilities: [] };
  const manager = { userId: 3, role: "member", capabilities: ["manage_feeds"] };
  const invited = { userId: 4, role: "member", capabilities: [] };
  const invitedMgr = { userId: 5, role: "member", capabilities: ["manage_feeds"] };

  assert.equal(feedsAuth.canManageFeeds(admin), true);
  assert.equal(feedsAuth.canManageFeeds(manager), true);
  assert.equal(feedsAuth.canManageFeeds(member), false);
  assert.equal(feedsAuth.canManageFeeds(invited), false);
  assert.equal(feedsAuth.canManageFeeds(invitedMgr), true);

  assert.equal(feedsAuth.canReadFeeds(admin), true);
  assert.equal(feedsAuth.canReadFeeds(member), true);
  assert.equal(feedsAuth.canReadFeeds(manager), true);
  assert.equal(feedsAuth.canReadFeeds(invited), false);
  assert.equal(feedsAuth.canReadFeeds(invitedMgr), true);
  assert.equal(feedsAuth.requireFeedsRead(invited)?.status, 403);
  assert.equal(feedsAuth.requireFeedsRead(member), null);

  const shared = { scope: "shared", owner_id: null, shared_with: null, active: 1 };
  const privOther = { scope: "user", owner_id: 1, shared_with: null, active: 1 };
  const privOwn = { scope: "user", owner_id: 2, shared_with: null, active: 1 };
  const privShared = { scope: "user", owner_id: 1, shared_with: "[2]", active: 1 };
  const privBadJson = { scope: "user", owner_id: 1, shared_with: "{bad", active: 1 };
  const inactive = { scope: "shared", owner_id: null, shared_with: null, active: 0 };

  assert.equal(feedsAuth.canAccessAgentForFeeds(shared, member), true);
  assert.equal(feedsAuth.canAccessAgentForFeeds(privOwn, member), true);
  assert.equal(feedsAuth.canAccessAgentForFeeds(privShared, member), true);
  assert.equal(feedsAuth.canAccessAgentForFeeds(privOther, member), false);
  assert.equal(feedsAuth.canAccessAgentForFeeds(privBadJson, member), false);
  assert.equal(feedsAuth.canAccessAgentForFeeds(inactive, member), false);

  assert.equal(feedsAuth.canAccessAgentForFeeds(privOther, admin), true);
  assert.equal(feedsAuth.canAccessAgentForFeeds(inactive, admin), true);
  assert.equal(feedsAuth.canAccessAgentForFeeds(privOther, manager), true);

  // Parity check: SQL listAgents({ userId }) matches TS canAccessAgentForFeeds() for every seeded agent.
  const allSeeded = listAgents({ includeInactive: true });
  const sqlVisibleSlugs = listAgents({ userId: member.userId }).map((a) => a.slug).sort();
  const tsVisibleSlugs = allSeeded.filter((a) => feedsAuth.canAccessAgentForFeeds(a, member)).map((a) => a.slug).sort();
  assert.deepEqual(tsVisibleSlugs, sqlVisibleSlugs);
});

test("team member can read visible agents and items, while private/inactive agents and foreign items return 404", async () => {
  const listRes = await agentsListRoute.GET(authedReq("http://localhost/api/feeds/agents-list", memberKey));
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.deepEqual(
    listData.agents.map((a: { slug: string }) => a.slug).sort(),
    ["botley", "sam-bot", "shared-priv"],
  );

  // Batch returns botley and silently drops secret + archived.
  const batchRes = await batchRoute.GET(
    authedReq("http://localhost/api/feeds/batch?agents=botley,secret,archived", memberKey),
  );
  assert.equal(batchRes.status, 200);
  const batchData = await batchRes.json();
  assert.deepEqual(batchData.agents.map((a: { slug: string }) => a.slug), ["botley"]);
  assert.equal(batchData.agents[0].items.length, 1);
  assert.equal(batchData.agents[0].items[0].id, 101);

  // GET /api/feeds
  assert.equal((await feedsRoute.GET(authedReq("http://localhost/api/feeds?agent=botley", memberKey))).status, 200);
  assert.equal((await feedsRoute.GET(authedReq("http://localhost/api/feeds?agent=secret", memberKey))).status, 404);
  assert.equal((await feedsRoute.GET(authedReq("http://localhost/api/feeds?agent=archived", memberKey))).status, 404);

  // GET /api/feeds/items
  assert.equal((await itemsRoute.GET(authedReq("http://localhost/api/feeds/items?agent=botley", memberKey))).status, 200);
  assert.equal((await itemsRoute.GET(authedReq("http://localhost/api/feeds/items?agent=secret", memberKey))).status, 404);

  // GET /api/feeds/items/[id]: allowed for botley's item, 404 for secret's item (even via ?agent=botley) or private agent.
  const detailOk = await itemDetailRoute.GET(
    authedReq("http://localhost/api/feeds/items/101?agent=botley", memberKey),
    { params: Promise.resolve({ id: "101" }) },
  );
  assert.equal(detailOk.status, 200);
  const detailSecretItemViaBotley = await itemDetailRoute.GET(
    authedReq("http://localhost/api/feeds/items/202?agent=botley", memberKey),
    { params: Promise.resolve({ id: "202" }) },
  );
  assert.equal(detailSecretItemViaBotley.status, 404);
  const detailSecretAgent = await itemDetailRoute.GET(
    authedReq("http://localhost/api/feeds/items/202?agent=secret", memberKey),
    { params: Promise.resolve({ id: "202" }) },
  );
  assert.equal(detailSecretAgent.status, 404);

  // GET /api/feeds/items/by-url, notes, reads, features
  assert.equal(
    (await byUrlRoute.GET(authedReq("http://localhost/api/feeds/items/by-url?url=https://example.com/post-1&agent=botley", memberKey))).status,
    200,
  );
  assert.equal(
    (await byUrlRoute.GET(authedReq("http://localhost/api/feeds/items/by-url?url=https://example.com/secret-post&agent=secret", memberKey))).status,
    404,
  );
  assert.equal((await notesRoute.GET(authedReq("http://localhost/api/feeds/notes?agent=botley", memberKey))).status, 200);
  assert.equal((await notesRoute.GET(authedReq("http://localhost/api/feeds/notes?agent=secret", memberKey))).status, 404);
  assert.equal((await readsRoute.GET(authedReq("http://localhost/api/feeds/reads?agent=botley", memberKey))).status, 200);
  assert.equal((await readsRoute.GET(authedReq("http://localhost/api/feeds/reads?agent=secret", memberKey))).status, 404);
  assert.equal((await featuresRoute.GET(authedReq("http://localhost/api/feeds/features?agent=botley", memberKey))).status, 200);
  assert.equal((await featuresRoute.GET(authedReq("http://localhost/api/feeds/features?agent=secret", memberKey))).status, 404);
  // og-image passes auth for team member (400 missing ?url, not 403)
  assert.equal((await ogImageRoute.GET(authedReq("http://localhost/api/feeds/og-image", memberKey))).status, 400);
});

test("team member without manage_feeds is denied (403) on all feed mutation and manager-only routes", async () => {
  const jsonInit = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const checks: Array<[string, Promise<Response>]> = [
    ["POST /api/feeds", feedsRoute.POST(authedReq("http://localhost/api/feeds", memberKey, jsonInit("POST", { agentSlug: "botley", url: "https://example.com/rss" })))],
    ["PATCH /api/feeds", feedsRoute.PATCH(authedReq("http://localhost/api/feeds", memberKey, jsonInit("PATCH", { agentSlug: "botley", feedId: 1, favorite: true })))],
    ["DELETE /api/feeds", feedsRoute.DELETE(authedReq("http://localhost/api/feeds?agent=botley&feedId=1", memberKey, { method: "DELETE" }))],
    ["POST /api/feeds/items", itemsRoute.POST(authedReq("http://localhost/api/feeds/items", memberKey, jsonInit("POST", { agentSlug: "botley", itemId: 101 })))],
    ["POST /api/feeds/notes", notesRoute.POST(authedReq("http://localhost/api/feeds/notes", memberKey, jsonInit("POST", { agentSlug: "botley", type: "take", content: "hi" })))],
    ["POST /api/feeds/features", featuresRoute.POST(authedReq("http://localhost/api/feeds/features", memberKey, jsonInit("POST", { agentSlug: "botley", features: [] })))],
    ["POST /api/feeds/sync-agents", syncAgentsRoute.POST(authedReq("http://localhost/api/feeds/sync-agents", memberKey, jsonInit("POST", {})))],
    ["POST /api/feeds/refresh", refreshRoute.POST(authedReq("http://localhost/api/feeds/refresh", memberKey, jsonInit("POST", { agentSlug: "botley" })))],
    ["POST /api/feeds/process", processRoute.POST(authedReq("http://localhost/api/feeds/process", memberKey, jsonInit("POST", { agentSlug: "botley", itemId: 101, depth: "skim" })))],
    ["POST /api/feeds/run", runRoute.POST(authedReq("http://localhost/api/feeds/run", memberKey, jsonInit("POST", {})))],
    ["POST /api/feeds/research", researchRoute.POST(authedReq("http://localhost/api/feeds/research", memberKey, jsonInit("POST", { agentSlug: "botley" })))],
    ["POST /api/feeds/refresh-interests", refreshInterestsRoute.POST(authedReq("http://localhost/api/feeds/refresh-interests", memberKey, jsonInit("POST", { agentSlug: "botley" })))],
    ["POST /api/feeds/read-url", readUrlRoute.POST(authedReq("http://localhost/api/feeds/read-url", memberKey, jsonInit("POST", { url: "https://example.com" })))],
    ["POST /api/feeds/weekly-digest", weeklyDigestRoute.POST(authedReq("http://localhost/api/feeds/weekly-digest", memberKey, jsonInit("POST", { agentSlug: "botley" })))],
    ["GET /api/feeds/stats", statsRoute.GET(authedReq("http://localhost/api/feeds/stats", memberKey))],
    ["GET /api/feeds/items-across-agents", acrossRoute.GET(authedReq("http://localhost/api/feeds/items-across-agents", memberKey))],
    ["GET /api/feeds/reading-list", readingListRoute.GET(authedReq("http://localhost/api/feeds/reading-list?agent=botley", memberKey))],
    ["POST /api/feeds/reading-list", readingListRoute.POST(authedReq("http://localhost/api/feeds/reading-list", memberKey, jsonInit("POST", { agentSlug: "botley", url: "https://example.com" })))],
  ];

  for (const [label, promise] of checks) {
    const res = await promise;
    assert.equal(res.status, 403, `${label} should return 403 for read-only team member`);
  }
});

test("invited outside collaborator without manage_feeds gets 403 on all feeds reads; admin and manage_feeds keep full access", async () => {
  assert.equal((await agentsListRoute.GET(authedReq("http://localhost/api/feeds/agents-list", invitedKey))).status, 403);
  assert.equal((await batchRoute.GET(authedReq("http://localhost/api/feeds/batch?agents=botley", invitedKey))).status, 403);
  assert.equal((await feedsRoute.GET(authedReq("http://localhost/api/feeds?agent=botley", invitedKey))).status, 403);
  assert.equal((await itemsRoute.GET(authedReq("http://localhost/api/feeds/items?agent=botley", invitedKey))).status, 403);
  assert.equal((await ogImageRoute.GET(authedReq("http://localhost/api/feeds/og-image", invitedKey))).status, 403);
  assert.equal(
    (await itemDetailRoute.GET(authedReq("http://localhost/api/feeds/items/101?agent=botley", invitedKey), { params: Promise.resolve({ id: "101" }) })).status,
    403,
  );

  // Admin and manage_feeds users still see private agents and secret items.
  for (const [label, key] of [["admin", adminKey], ["manager", managerKey], ["invited manager", invitedMgrKey]] as const) {
    const listRes = await agentsListRoute.GET(authedReq("http://localhost/api/feeds/agents-list", key));
    assert.equal(listRes.status, 200, `${label} agents-list`);
    const slugs = (await listRes.json()).agents.map((a: { slug: string }) => a.slug);
    assert.ok(slugs.includes("secret"), `${label} should still see private agent`);

    const secretDetail = await itemDetailRoute.GET(
      authedReq("http://localhost/api/feeds/items/202?agent=secret", key),
      { params: Promise.resolve({ id: "202" }) },
    );
    assert.equal(secretDetail.status, 200, `${label} secret item detail`);
  }
});
