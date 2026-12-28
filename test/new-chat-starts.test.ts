// The inbox New button's usual pairs, the `projects` flag, and members not picking models.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as FeaturesModule from "../lib/features";
import type * as StartsModule from "../lib/new-chat-starts";

const dataDir = mkdtempSync(join(tmpdir(), "new-chat-starts-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-new-chat-starts-0123456789";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { usualStarts, startLabel }: typeof StartsModule = await import("../lib/new-chat-starts" + ".ts");
const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread, getThread, createProject }: typeof DbModule = await import("../lib/db" + ".ts");
const { setFeatureOverride }: typeof FeaturesModule = await import("../lib/features" + ".ts");
const threadsRoute = await import("../app/api/threads/route" + ".ts");
const threadRoute = await import("../app/api/threads/[id]/route" + ".ts");
const projectsRoute = await import("../app/api/projects/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

// ── usualStarts ──

const agents = [{ id: "botley", name: "Botley" }, { id: "generic", name: "Generic" }];
const sessions = (extra: Record<string, unknown> = {}) => ({ harnesses: [{ id: "chat" }], default: "chat", ...extra });
const workspaces: StartsModule.StartWorkspace[] = [
  { id: "default", name: "Limited Chat", kind: "virtual", workspace_id: null },
  { id: "linked:docs", name: "Docs", kind: "linked", workspace_id: "docs", root_path: "/srv/docs" },
  { id: "linked:mkt", name: "Marketing", kind: "linked", workspace_id: "mkt", root_path: "/srv/mkt", agent_id: "botley", sessions: sessions() },
  { id: "manifest:site", name: "Site", kind: "manifest", manifest_id: "site", workspace_id: null },
  { id: "inst-1", name: "Site (1)", kind: "managed", manifest_id: "site", workspace_id: "inst-1", root_path: "/srv/inst-1" },
];
const now = Date.parse("2026-12-04T12:00:00Z");
const hour = (n: number) => new Date(now - n * 3_600_000).toISOString();
const day = (n: number) => new Date(now - n * 86_400_000).toISOString();

test("usualStarts ranks the person's pairs by count, then recency, and folds instances into their template", () => {
  const threads = [
    { agentId: "generic", workspaceId: "docs", updatedAt: hour(18) },
    { agentId: "botley", workspaceId: "mkt", updatedAt: hour(12) },
    { agentId: "botley", workspaceId: "mkt", updatedAt: hour(24) },
    { agentId: "generic", workspaceId: "inst-1", updatedAt: day(4) },
    { agentId: "generic", workspaceId: null, updatedAt: day(5) },
    { agentId: "generic", workspaceId: "docs", updatedAt: day(200) }, // outside the window
    { agentId: "generic", workspaceId: "gone", updatedAt: day(1) }, // workspace no longer listed
    { agentId: "botley", workspaceId: "docs", updatedAt: day(1), readOnly: true }, // someone else's
  ];
  const { primary, others } = usualStarts({ threads, workspaces, agents, fallbackAgentId: "generic", now });
  assert.equal(primary && startLabel(primary), "Botley · Marketing");
  assert.deepEqual(others.map((p) => [p.agentId, p.workspaceId]), [["generic", "docs"], ["generic", "manifest:site"], ["generic", null]]);
});

test("usualStarts picks the 48-hour most-used pair for primary while keeping 90-day ranking in others", () => {
  const threads = [
    // Old 90-day leader: 4 chats 10–13 days ago
    { agentId: "generic", workspaceId: "docs", updatedAt: day(10) },
    { agentId: "generic", workspaceId: "docs", updatedAt: day(11) },
    { agentId: "generic", workspaceId: "docs", updatedAt: day(12) },
    { agentId: "generic", workspaceId: "docs", updatedAt: day(13) },
    // Recent 48-hour shift: 2 chats vs 1
    { agentId: "botley", workspaceId: "mkt", updatedAt: hour(4) },
    { agentId: "botley", workspaceId: "mkt", updatedAt: hour(20) },
    { agentId: "generic", workspaceId: "inst-1", updatedAt: hour(2) },
  ];
  const { primary, others } = usualStarts({ threads, workspaces, agents, fallbackAgentId: "generic", now });
  assert.equal(primary && startLabel(primary), "Botley · Marketing");
  assert.deepEqual(others.map((p) => [p.agentId, p.workspaceId]), [["generic", "docs"], ["generic", "manifest:site"]]);
});

test("usualStarts breaks 48-hour count ties by most recent activity", () => {
  const threads = [
    { agentId: "botley", workspaceId: "mkt", updatedAt: hour(30) },
    { agentId: "generic", workspaceId: "docs", updatedAt: hour(6) },
  ];
  const { primary, others } = usualStarts({ threads, workspaces, agents, fallbackAgentId: "generic", now });
  assert.equal(primary && startLabel(primary), "Generic · Docs");
  assert.deepEqual(others.map((p) => [p.agentId, p.workspaceId]), [["botley", "mkt"]]);
});

test("usualStarts falls back to most-recently-used pair in 90 days when the 48-hour window is empty", () => {
  const threads = [
    // Higher 90-day count, older
    { agentId: "generic", workspaceId: "docs", updatedAt: day(10) },
    { agentId: "generic", workspaceId: "docs", updatedAt: day(11) },
    { agentId: "generic", workspaceId: "docs", updatedAt: day(12) },
    // Lower count, but most recently used (3 days ago, outside 48h)
    { agentId: "botley", workspaceId: "mkt", updatedAt: day(3) },
  ];
  const { primary, others } = usualStarts({ threads, workspaces, agents, fallbackAgentId: "generic", now });
  assert.equal(primary && startLabel(primary), "Botley · Marketing");
  assert.deepEqual(others.map((p) => [p.agentId, p.workspaceId]), [["generic", "docs"]]);
});

test("older chats with no stored agent count as the selected agent, not a nameless one", () => {
  const threads = [
    { agentId: null, workspaceId: "docs", updatedAt: day(1) },
    { agentId: null, workspaceId: "docs", updatedAt: day(2) },
    { agentId: "generic", workspaceId: "docs", updatedAt: day(3) },
  ];
  const { primary, others } = usualStarts({ threads, workspaces, agents, fallbackAgentId: "generic", now });
  assert.equal(primary && startLabel(primary), "Generic · Docs");
  assert.deepEqual(others, []);
});

test("an admin-pinned workspace leads, as its bound agent, and drops out of the others", () => {
  const pinned = workspaces.map((w) => (w.id === "linked:mkt" ? { ...w, sessions: sessions({ newChatDefault: true }) } : w));
  const threads = [1, 2, 3].map((n) => ({ agentId: "generic", workspaceId: "docs", updatedAt: day(n) }))
    .concat([{ agentId: "botley", workspaceId: "mkt", updatedAt: day(4) }]);
  const { primary, others } = usualStarts({ threads, workspaces: pinned, agents, fallbackAgentId: "generic", now });
  assert.deepEqual(primary && [primary.agentId, primary.workspaceId, primary.pinned], ["botley", "mkt", true]);
  assert.deepEqual(others.map((p) => p.workspaceId), ["docs"]);
});

test("no history: the first real workspace the person can use, as its bound agent; Default only when nothing else", () => {
  const member = workspaces.filter((w) => w.id === "default" || w.id === "linked:mkt");
  assert.deepEqual(usualStarts({ threads: [], workspaces: member, agents, fallbackAgentId: "generic", now }).primary?.key, "botley|mkt");
  const onlyDefault = workspaces.filter((w) => w.id === "default");
  assert.deepEqual(usualStarts({ threads: [], workspaces: onlyDefault, agents, fallbackAgentId: "generic", now }).primary?.key, "generic|");
});

const isOrch = (w: StartsModule.StartWorkspace) => (w.sessions as { orchestrator?: boolean } | undefined)?.orchestrator === true;

test("orchestrator workspaces are ranked like any other workspace, and retired agents are never offered", () => {
  const withOrch: StartsModule.StartWorkspace[] = [
    ...workspaces,
    { id: "linked:orch", name: "Orchestrator", kind: "linked", workspace_id: "orch", root_path: "/srv/orch", agent_id: "botley", sessions: sessions({ orchestrator: true }) },
  ];
  const threads = [
    { agentId: "botley", workspaceId: "orch", updatedAt: day(1) },
    { agentId: "botley", workspaceId: "orch", updatedAt: day(2) },
    { agentId: "botley", workspaceId: "mkt", updatedAt: day(3) },
    { agentId: "retired", workspaceId: "docs", updatedAt: day(1) },
  ];
  const { primary, others } = usualStarts({ threads, workspaces: withOrch, agents, fallbackAgentId: "generic", now, isOrchestrator: isOrch });
  assert.equal(primary && startLabel(primary), "Botley · Orchestrator");
  assert.deepEqual(others.map((p) => [p.agentId, p.workspaceId]), [["botley", "mkt"]]);
});

test("orchestrator workspaces can be pinned via newChatDefault, but are skipped by the no-history fallback", () => {
  const orchFirst: StartsModule.StartWorkspace[] = [
    { id: "linked:orch", name: "Orchestrator", kind: "linked", workspace_id: "orch", root_path: "/srv/orch", agent_id: "botley", sessions: sessions({ orchestrator: true }) },
    ...workspaces,
  ];
  assert.equal(usualStarts({ threads: [], workspaces: orchFirst, agents, fallbackAgentId: "generic", isOrchestrator: isOrch, now }).primary?.workspaceId, "docs");

  const onlyOrchAndDefault: StartsModule.StartWorkspace[] = [
    { id: "linked:orch", name: "Orchestrator", kind: "linked", workspace_id: "orch", root_path: "/srv/orch", agent_id: "botley", sessions: sessions({ orchestrator: true }) },
    workspaces[0],
  ];
  assert.equal(usualStarts({ threads: [], workspaces: onlyOrchAndDefault, agents, fallbackAgentId: "generic", isOrchestrator: isOrch, now }).primary?.workspaceId, null);

  const pinnedOrch = orchFirst.map((w) => (w.id === "linked:orch" ? { ...w, sessions: sessions({ orchestrator: true, newChatDefault: true }) } : w));
  const { primary } = usualStarts({ threads: [], workspaces: pinnedOrch, agents, fallbackAgentId: "generic", isOrchestrator: isOrch, now });
  assert.deepEqual(primary && [primary.agentId, primary.workspaceId, primary.pinned], ["botley", "orch", true]);
});

// ── Routes: members don't pick models; projects off drops project filing ──

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (1, 'admin@example.com', 'Admin', 'admin', 'team')").run();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (2, 'member@example.com', 'Member', 'member', 'team')").run();
const adminKey = generateApiKey(1, "cli").rawKey;
const memberKey = generateApiKey(2, "cli").rawKey;
const json = (path: string, key: string, method: string, body?: unknown) =>
  new Request(`http://example.com${path}`, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

test("a member's chat keeps Auto: model and reasoning picks are dropped on create and update", async () => {
  assert.equal((await threadsRoute.POST(json("/api/threads", memberKey, "POST", { id: "m-1", model: "big-model" }))).status, 201);
  assert.equal(getThread("m-1")?.model, "auto");
  await threadRoute.PATCH(json("/api/threads/m-1", memberKey, "PATCH", { model: "big-model", reasoningLevel: "high", title: "Renamed" }), { params: Promise.resolve({ id: "m-1" }) });
  const t = getThread("m-1")!;
  assert.equal(t.model, "auto");
  assert.equal(t.reasoning_level ?? null, null);
  assert.equal(t.title, "Renamed");
});

test("an admin's model and reasoning picks still apply", async () => {
  await threadsRoute.POST(json("/api/threads", adminKey, "POST", { id: "a-1", model: "big-model" }));
  await threadRoute.PATCH(json("/api/threads/a-1", adminKey, "PATCH", { reasoningLevel: "high" }), { params: Promise.resolve({ id: "a-1" }) });
  assert.equal(getThread("a-1")?.model, "big-model");
  assert.equal(getThread("a-1")?.reasoning_level, "high");
});

test("projects off: the projects API 404s and chats aren't filed or moved; stored filing is kept", async () => {
  const project = createProject({ name: "Launch", userId: 2 });
  createThread({ id: "p-1", userId: 2, projectId: project.id });
  setFeatureOverride("projects", false, "test");
  try {
    assert.equal((await projectsRoute.GET(json("/api/projects", memberKey, "GET"))).status, 404);
    assert.equal((await projectsRoute.POST(json("/api/projects", memberKey, "POST", { name: "New" }))).status, 404);
    await threadsRoute.POST(json("/api/threads", memberKey, "POST", { id: "p-2", projectId: project.id }));
    assert.equal(getThread("p-2")?.project_id ?? null, null);
    await threadRoute.PATCH(json("/api/threads/p-1", memberKey, "PATCH", { projectId: null }), { params: Promise.resolve({ id: "p-1" }) });
    assert.equal(getThread("p-1")?.project_id, project.id);
  } finally {
    setFeatureOverride("projects", null, "test");
  }
  assert.equal((await projectsRoute.GET(json("/api/projects", memberKey, "GET"))).status, 200);
});
