import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  canRunSkill,
  getConcurrencyLimit,
  isAutoRunCombo,
  isSkillAllowed,
} from "../src/runtime/skills/acl-skills.js";
import { getJobs } from "../src/runtime/skills/registry.js";

afterEach(() => getJobs().clear());

function addJob(id, userId, status) {
  getJobs().set(id, { jobId: id, userId, status });
}

const acl = (skills) => ({ skills });

// ── isSkillAllowed ──

test("isSkillAllowed denies everything when skills are disabled or absent", () => {
  assert.equal(isSkillAllowed("report", acl({ enabled: false, allowed: ["*"] })), false);
  assert.equal(isSkillAllowed("report", acl({ allowed: ["report"] })), false);
  assert.equal(isSkillAllowed("report", {}), false);
  assert.equal(isSkillAllowed("report", null), false);
});

test("isSkillAllowed honours the wildcard and exact names only", () => {
  assert.equal(isSkillAllowed("anything", acl({ enabled: true, allowed: ["*"] })), true);
  const listed = acl({ enabled: true, allowed: ["report"] });
  assert.equal(isSkillAllowed("report", listed), true);
  assert.equal(isSkillAllowed("Report", listed), false);
  assert.equal(isSkillAllowed("report-admin", listed), false);
  assert.equal(isSkillAllowed("report", acl({ enabled: true })), false);
});

// ── getConcurrencyLimit ──

test("getConcurrencyLimit defaults to zero and coerces numeric strings", () => {
  assert.equal(getConcurrencyLimit({}), 0);
  assert.equal(getConcurrencyLimit(acl({ concurrency_limit: "3" })), 3);
});

// ── isAutoRunCombo ──

test("isAutoRunCombo matches only the configured skill and channel", () => {
  const a = acl({ auto_run_combos: [{ skill: "report", channels: ["C_OPS"] }] });
  assert.equal(isAutoRunCombo({ acl: a, skillName: "report", channelId: "C_OPS" }), true);
  assert.equal(isAutoRunCombo({ acl: a, skillName: "report", channelId: "C_GENERAL" }), false);
  assert.equal(isAutoRunCombo({ acl: a, skillName: "deploy", channelId: "C_OPS" }), false);
});

test("isAutoRunCombo uses __dm__ for direct messages only", () => {
  const a = acl({ auto_run_combos: [{ skill: "report", channels: ["__dm__"] }] });
  assert.equal(isAutoRunCombo({ acl: a, skillName: "report", channelId: "D_1", isDM: true }), true);
  assert.equal(isAutoRunCombo({ acl: a, skillName: "report", channelId: "C_OPS", isDM: false }), false);
});

test("isAutoRunCombo lets a blocked channel override a matching combo", () => {
  const a = acl({
    auto_run_combos: [{ skill: "report", channels: ["C_OPS"] }],
    auto_run_blocked_channels: ["C_OPS"],
  });
  assert.equal(isAutoRunCombo({ acl: a, skillName: "report", channelId: "C_OPS" }), false);
});

test("isAutoRunCombo supports '*' wildcard channels while honoring blocked channels", () => {
  const a = acl({
    auto_run_combos: [{ skill: "report", channels: ["*"] }],
    auto_run_blocked_channels: ["C_BLOCKED"],
  });
  assert.equal(isAutoRunCombo({ acl: a, skillName: "report", channelId: "C_ANY", isDM: false }), true);
  assert.equal(isAutoRunCombo({ acl: a, skillName: "report", channelId: "D_1", isDM: true }), true);
  assert.equal(isAutoRunCombo({ acl: a, skillName: "report", channelId: "C_BLOCKED", isDM: false }), false);
});

test("isAutoRunCombo tolerates missing or malformed combo config", () => {
  assert.equal(isAutoRunCombo({ acl: {}, skillName: "report", channelId: "C_OPS" }), false);
  assert.equal(isAutoRunCombo({ acl: acl({ auto_run_combos: "report" }), skillName: "report", channelId: "C_OPS" }), false);
  assert.equal(isAutoRunCombo({ acl: acl({ auto_run_combos: [{ skill: "report" }] }), skillName: "report", channelId: "C_OPS" }), false);
});

// ── canRunSkill ──

test("canRunSkill denies disallowed skills with a message only outside ambient mode", () => {
  const a = acl({ enabled: true, allowed: ["report"] });
  const direct = canRunSkill({ acl: a, deployment: {}, skillName: "deploy", userId: "U1" });
  assert.equal(direct.ok, false);
  assert.equal(direct.reason, "not_allowed");
  assert.match(direct.message, /deploy/);

  const ambient = canRunSkill({ acl: a, deployment: {}, skillName: "deploy", userId: "U1", isAmbient: true });
  assert.deepEqual(ambient, { ok: false, reason: "not_allowed", message: "" });
});

test("canRunSkill checks the allow list before concurrency", () => {
  addJob("j1", "U1", "running");
  const r = canRunSkill({ acl: acl({ enabled: true, allowed: [], concurrency_limit: 1 }), deployment: {}, skillName: "report", userId: "U1" });
  assert.equal(r.reason, "not_allowed");
});

test("canRunSkill enforces the per-user limit counting running and pending jobs", () => {
  const a = acl({ enabled: true, allowed: ["*"], concurrency_limit: 2 });
  addJob("j1", "U1", "running");
  assert.deepEqual(canRunSkill({ acl: a, deployment: {}, skillName: "report", userId: "U1" }), { ok: true });

  addJob("j2", "U1", "pending");
  const r = canRunSkill({ acl: a, deployment: {}, skillName: "report", userId: "U1" });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "user_limit");
  assert.match(r.message, /2\/2/);
});

test("canRunSkill ignores finished jobs and other users for the per-user limit", () => {
  const a = acl({ enabled: true, allowed: ["*"], concurrency_limit: 1 });
  addJob("j1", "U1", "done");
  addJob("j2", "U1", "failed");
  addJob("j3", "U2", "running");
  assert.deepEqual(canRunSkill({ acl: a, deployment: {}, skillName: "report", userId: "U1" }), { ok: true });
});

test("canRunSkill treats a zero per-user limit as unlimited", () => {
  const a = acl({ enabled: true, allowed: ["*"], concurrency_limit: 0 });
  for (let i = 0; i < 5; i += 1) addJob(`j${i}`, "U1", "running");
  assert.deepEqual(canRunSkill({ acl: a, deployment: {}, skillName: "report", userId: "U1" }), { ok: true });
});

test("canRunSkill enforces the deployment-wide limit across users", () => {
  const a = acl({ enabled: true, allowed: ["*"] });
  addJob("j1", "U2", "running");
  const r = canRunSkill({ acl: a, deployment: { skills: { global_max: 1 } }, skillName: "report", userId: "U1" });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "global_limit");
  assert.match(r.message, /1\/1/);
});

test("canRunSkill defaults the deployment-wide limit to eight active jobs", () => {
  const a = acl({ enabled: true, allowed: ["*"] });
  for (let i = 0; i < 7; i += 1) addJob(`j${i}`, `U${i + 10}`, "running");
  assert.deepEqual(canRunSkill({ acl: a, deployment: {}, skillName: "report", userId: "U1" }), { ok: true });

  addJob("j7", "U99", "pending");
  assert.equal(canRunSkill({ acl: a, deployment: {}, skillName: "report", userId: "U1" }).reason, "global_limit");
});
