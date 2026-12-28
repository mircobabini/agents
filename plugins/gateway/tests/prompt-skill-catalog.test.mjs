import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPromptParts, visibleSkillNames } from "../src/runtime/prompt-builder.js";

const config = { identity: { assistant_name: "Botley" }, deployment: { name: "test" } };
const skills = [
  { name: "acme-license-release", description: "Push Acme releases to the license server", examples: ["push the acme-mailer release"], explicit: false },
  { name: "acme-screenshots", description: "Capture Acme screenshots", params: ["TOPIC", "DESCRIPTION", "REFRESH"], required_params: ["TOPIC", "DESCRIPTION"], examples: [], explicit: false },
  { name: "pr-review", description: "Review a PR", examples: [], explicit: false },
  { name: "digest-sip", description: "cron utility", examples: [], explicit: true },
];
const base = { config, profile: null, memories: [], history: [], skills };
const teamContext = { platform: "slack", permissionLevel: "chat", userName: "Jordan", workspace: "acme" };

test("non-admin with skills gets only their allowed, non-explicit skills", () => {
  const { dynamic } = buildSystemPromptParts({
    ...base,
    context: teamContext,
    acl: { tools: { enabled: false }, skills: { enabled: true, allowed: ["acme-license-release", "acme-screenshots", "digest-sip"] } },
  });
  assert.ok(dynamic.includes("Skills this user can run"));
  assert.ok(dynamic.includes("`acme-screenshots` — Capture Acme screenshots Params: TOPIC, DESCRIPTION, REFRESH (optional)."));
  assert.ok(dynamic.includes("`acme-license-release` — Push Acme releases to the license server Example ask: \"push the acme-mailer release\""));
  assert.ok(!dynamic.includes("`pr-review`"), "unallowed skill must not be listed");
  assert.ok(!dynamic.includes("digest-sip"), "explicit-only skill must not be listed");
  assert.ok(dynamic.includes('"use the <name> skill to <their specifics>"'));
  assert.ok(dynamic.includes("`!skill run <name> PARAM=\"value\" ...`"));
  assert.ok(dynamic.includes("You can't start a run from your own reply"));
  assert.ok(!dynamic.includes("Running `"), "the run-announcement token must not appear in the prompt");
});

test("wildcard allow lists every non-explicit skill", () => {
  const { dynamic } = buildSystemPromptParts({
    ...base,
    context: teamContext,
    acl: { tools: { enabled: false }, skills: { enabled: true, allowed: ["*"] } },
  });
  assert.ok(dynamic.includes("`acme-license-release`"));
  assert.ok(dynamic.includes("`pr-review`"));
  assert.ok(!dynamic.includes("digest-sip"));
});

test("no catalog when skills are disabled or none passed", () => {
  const off = buildSystemPromptParts({ ...base, context: teamContext, acl: { tools: { enabled: false }, skills: { enabled: false, allowed: [] } } });
  assert.ok(!off.dynamic.includes("Skills this user can run"));
  const none = buildSystemPromptParts({ ...base, skills: [], context: teamContext, acl: { tools: { enabled: false }, skills: { enabled: true, allowed: ["*"] } } });
  assert.ok(!none.dynamic.includes("Skills this user can run"));
});

test("admin block is unchanged (points at the skills dir, no catalog)", () => {
  const { dynamic } = buildSystemPromptParts({
    ...base,
    context: { ...teamContext, permissionLevel: "admin" },
    acl: { tools: { enabled: true, allow: ["*"] }, skills: { enabled: true, allowed: ["*"] } },
  });
  assert.ok(!dynamic.includes("Skills this user can run"));
  assert.ok(dynamic.includes("To find what skills exist"));
});

test("visibleSkillNames matches the catalog filter", () => {
  assert.deepEqual(visibleSkillNames({ skills: { allowed: ["acme-license-release", "digest-sip"] } }, skills), ["acme-license-release"]);
  assert.deepEqual(visibleSkillNames({ skills: { allowed: ["*"] } }, skills), ["acme-license-release", "acme-screenshots", "pr-review"]);
  assert.deepEqual(visibleSkillNames({ skills: { allowed: [] } }, skills), []);
  assert.deepEqual(visibleSkillNames({}, null), []);
});
