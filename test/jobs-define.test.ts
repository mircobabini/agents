import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { canRunJobType, grantedJobPatterns, hasAnyJobGrant, matchesJobPattern, normalizeJobType } from "../lib/jobs/define.ts";
import { apiKeyScopeAllows, parseScopes } from "../lib/api-scopes.ts";

const base = {
  id: "video:render",
  label: "Render",
  input: z.object({ fps: z.number().default(30) }),
  executor: "exec" as const,
  command: () => ["true"],
};

test("normalizeJobType applies defaults and folds the executor into requires", () => {
  const t = normalizeJobType({ ...base, requires: ["render", "render"] });
  assert.deepEqual(t.requires, ["exec", "render"]);
  assert.equal(t.jail, true);
  assert.equal(t.maxAttempts, 1);
  assert.deepEqual(t.allowedProfiles, ["admin"]);
  assert.deepEqual(t.workspace, { mode: "none" });
  assert.equal(t.model, "claude-opus-5-5");
  const c = normalizeJobType({ id: "agent:x", label: "X", input: z.object({}), executor: "claude", prompt: () => "p" });
  assert.equal(c.maxAttempts, 2);
  const inproc = normalizeJobType({ id: "core:x", label: "X", input: z.object({}), executor: "in-process", run: async () => ({}) });
  assert.deepEqual(inproc.requires, ["in-process"]);
  assert.equal(inproc.jail, false);
});

test("normalizeJobType rejects malformed types with every problem listed", () => {
  assert.throws(() => normalizeJobType({ ...base, id: "render" }), /group:name/);
  assert.throws(() => normalizeJobType({ ...base, command: undefined }), /needs command/);
  assert.throws(() => normalizeJobType({ ...base, executor: "claude" }), /needs prompt/);
  assert.throws(() => normalizeJobType({ ...base, input: {} as never }), /zod schema/);
  assert.throws(() => normalizeJobType({ ...base, env: ["ANTHROPIC_API_KEY"] }), /reserved/);
  assert.throws(() => normalizeJobType({ ...base, env: ["JOB_INPUT"] }), /reserved/);
  assert.throws(() => normalizeJobType({ ...base, requires: ["Render!"] }), /capability/);
  assert.throws(() => normalizeJobType({ ...base, workspace: { mode: "shared" as never } }), /workspace.mode/);
  assert.throws(() => normalizeJobType({ ...base, maxAttempts: 0, timeoutMs: 5 }), /timeoutMs.*maxAttempts|maxAttempts.*timeoutMs|timeoutMs/);
  assert.throws(() => normalizeJobType({ ...base, env: ["CLAUDE_CODE_OAUTH_TOKEN"] }), /reserved/);
  assert.throws(() => normalizeJobType({ ...base, spawns: ["notatype"] }), /spawns/);
  assert.throws(() => normalizeJobType({ ...base, mounts: [] as never }), /mounts must be a function/);
  assert.doesNotThrow(() => normalizeJobType({ ...base, env: ["MODAL_TOKEN_ID"] }));
  assert.deepEqual(normalizeJobType(base).spawns, [], "no child types unless declared");
});

test("job patterns", () => {
  assert.equal(matchesJobPattern("*", "video:render"), true);
  assert.equal(matchesJobPattern("video:*", "video:render"), true);
  assert.equal(matchesJobPattern("video:*", "videox:render"), false);
  assert.equal(matchesJobPattern("video:render", "video:render"), true);
  assert.equal(matchesJobPattern("video:render", "video:revise"), false);
  assert.equal(matchesJobPattern("", "video:render"), false);
  assert.deepEqual(grantedJobPatterns(["manage_feeds", "jobs:video:*", "jobs:"]), ["video:*"]);
});

test("enqueue authz needs both an allowed profile and a jobs capability for members", () => {
  const render = normalizeJobType({ ...base, allowedProfiles: ["team"] });
  const member = { role: "member", toolProfile: "team", capabilities: ["jobs:video:*"] };
  assert.deepEqual(canRunJobType(member, render), { ok: true });
  assert.equal(canRunJobType({ ...member, capabilities: [] }, render).ok, false);
  assert.equal(canRunJobType({ ...member, capabilities: ["jobs:research:*"] }, render).ok, false);
  assert.equal(canRunJobType({ ...member, toolProfile: "guest" }, render).ok, false);
  assert.equal(canRunJobType({ ...member, toolProfile: null }, normalizeJobType({ ...base, allowedProfiles: ["*"] })).ok, true);
  assert.equal(canRunJobType({ role: "admin", toolProfile: "guest", capabilities: [] }, render).ok, true);
  const unjailed = normalizeJobType({ ...base, jail: false, allowedProfiles: ["*"] });
  const denied = canRunJobType({ ...member, capabilities: ["jobs:*"] }, unjailed);
  assert.equal(denied.ok, false);
  assert.match(!denied.ok ? denied.reason : "", /admin-only/);
  assert.equal(hasAnyJobGrant(member), true);
  assert.equal(hasAnyJobGrant({ role: "member", toolProfile: "chat", capabilities: [] }), false);
});

test("API key scopes: unscoped and legacy keys keep full access; scoped keys only where named", () => {
  assert.deepEqual(parseScopes('["jobs:worker", 3, ""]'), ["jobs:worker"]);
  assert.deepEqual(parseScopes(null), []);
  assert.deepEqual(parseScopes("not json"), []);
  assert.equal(apiKeyScopeAllows([], {}), true);
  assert.equal(apiKeyScopeAllows([], { scope: "jobs" }), true);
  assert.equal(apiKeyScopeAllows([], { scope: "jobs:worker", requireScope: true }), false);
  assert.equal(apiKeyScopeAllows(["jobs:worker"], {}), false);
  assert.equal(apiKeyScopeAllows(["jobs:worker"], { scope: "jobs" }), false);
  assert.equal(apiKeyScopeAllows(["jobs:worker"], { scope: "jobs:worker", requireScope: true }), true);
  assert.equal(apiKeyScopeAllows(["jobs"], { scope: "jobs" }), true);
  // Legacy, never-enforced labels (e.g. mint-api-key's default "admin") stay unscoped.
  assert.equal(apiKeyScopeAllows(["admin"], {}), true);
  assert.equal(apiKeyScopeAllows(["admin"], { scope: "jobs:worker", requireScope: true }), false);
  assert.equal(apiKeyScopeAllows(["admin", "jobs:worker"], {}), false);
});

test("prompt section lists types with their input fields and the hand-off rules", async () => {
  const { jobsPromptSection, describeInput } = await import("../lib/jobs/prompt-text.ts");
  const t = normalizeJobType({
    id: "video:animatic",
    label: "Animatic",
    description: "Cut a logo animatic to a song.",
    input: z.object({ song: z.string().describe("Song URL"), options: z.number().int().optional(), style: z.enum(["bold", "calm"]) }),
    executor: "claude",
    prompt: () => "p",
  });
  assert.equal(describeInput(t), 'song (string, required): Song URL; options (integer); style ("bold"|"calm", required)');
  const text = jobsPromptSection([t]);
  assert.match(text, /`video:animatic` — Cut a logo animatic/);
  assert.match(text, /Confirm the brief in ONE short message/);
  assert.match(text, /queueJob/);
});
