// Skills UI off by default; Create agent is for admins; voices UI retired (server plugin unchanged).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as FeaturesModule from "../lib/features";
import type * as HooksModule from "../lib/plugins/hooks";
import type * as WorkspacesModule from "../lib/workspaces";

const dataDir = mkdtempSync(join(tmpdir(), "skills-ui-off-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-skills-ui-off-0123456789";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { getFeatureStates, isFeatureEnabled, setFeatureOverride }: typeof FeaturesModule = await import("../lib/features" + ".ts");
const { addFilter, applyFilters }: typeof HooksModule = await import("../lib/plugins/hooks" + ".ts");
const agentsPlugin = (await import("../plugins/agents/index" + ".ts")).default;
const voicesPlugin = (await import("../plugins/voices/index" + ".ts")).default;
const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const fileRoute = await import("../app/api/context/[sectionId]/folders/[folderId]/[fileId]/route" + ".ts");
agentsPlugin.register(addFilter);
voicesPlugin.register(addFilter);
after(() => rmSync(dataDir, { recursive: true, force: true }));

type Ctx = WorkspacesModule.WorkspacePolicyContext;
const admin: Ctx = { user: { userId: 1, email: "a@example.com", role: "admin" } };
const member: Ctx = { user: { userId: 2, email: "m@example.com", role: "member" } };

test("the Skills UI is marked deprecated and hidden unless an admin turns skills.ui on", () => {
  const state = getFeatureStates().find((f) => f.id === "skills.ui");
  assert.ok(state);
  assert.equal(state.stage, "deprecated");
  assert.equal(state.default, false);
  assert.equal(state.override, null);
  assert.equal(state.enabled, false);
  assert.equal(isFeatureEnabled("skills.ui"), false);

  assert.equal(setFeatureOverride("skills.ui", true, "admin@example.com"), true);
  assert.equal(isFeatureEnabled("skills.ui"), true);
  assert.equal(setFeatureOverride("skills.ui", null, "admin@example.com"), true);
  assert.equal(isFeatureEnabled("skills.ui"), false);
});

test("Create agent: admins (and runs with no person) get saveAgent and the agent-builder skill; members don't", () => {
  const tools = (ctx: Ctx | undefined) => Object.keys(applyFilters("tools:register", {}, ctx) as Record<string, unknown>);
  const skills = (ctx: Ctx | undefined) => (applyFilters("skills:list", [], ctx) as Array<{ id: string }>).map((s) => s.id);
  assert.ok(tools(admin).includes("saveAgent"));
  assert.ok(tools(undefined).includes("saveAgent"));
  assert.ok(!tools(member).includes("saveAgent"));
  assert.ok(skills(admin).includes("agent-builder"));
  assert.ok(!skills(member).includes("agent-builder"));
});

test("voices: a chat with no voiceId gets no voice section; the server plugin still honors an explicit one", () => {
  const sections = (ctx: Ctx) => (applyFilters("system:promptSections", [], ctx) as Array<{ id: string }>).map((s) => s.id);
  assert.deepEqual(sections({ ...member }), []);
  assert.deepEqual(sections({ ...member, voiceId: "formal" }), ["voice-profile"]);
});

// ── The agent file route can't be used to create an agent either ──

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (1, 'admin@example.com', 'Admin', 'admin', 'team')").run();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (2, 'member@example.com', 'Member', 'member', 'team')").run();
const adminKey = generateApiKey(1, "cli").rawKey;
const memberKey = generateApiKey(2, "cli").rawKey;
const call = (method: string, folderId: string, key: string, body?: unknown) =>
  (fileRoute as Record<string, (r: Request, p: unknown) => Promise<Response>>)[method](
    new Request(`http://x/api/context/agents/folders/${folderId}/identity`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ sectionId: "agents", folderId, fileId: "identity" }) },
  );
const agentDir = (id: string) => join(dataDir, "context", "agents", id);

test("a member can't create an agent through the file route (PUT, PATCH, or GET's auto-create)", async () => {
  const put = await call("PUT", "sneaky", memberKey, { name: "Sneaky", content: "# Sneaky" });
  assert.equal(put.status, 403);
  assert.equal((await put.json()).error, "Only admins can create agents");
  assert.equal((await call("PATCH", "sneaky", memberKey, { content: "# Sneaky" })).status, 403);
  assert.equal((await call("GET", "sneaky", memberKey)).status, 403);
  assert.equal(existsSync(agentDir("sneaky")), false);
});

test("an admin still can, and a member's read of an existing agent still works", async () => {
  assert.equal((await call("PUT", "helper", adminKey, { name: "Helper", content: "# Helper" })).status, 200);
  assert.equal(existsSync(agentDir("helper")), true);
  assert.equal((await call("GET", "helper", memberKey)).status, 200);
});
