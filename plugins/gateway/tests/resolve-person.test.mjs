import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePerson } from "../src/config/resolve-person.js";
import { getProfileDefinition, resolveSlackUserProfile } from "../src/config/resolve-profile.js";

const people = {
  alice: { admin: true, emails: ["Alice@Example.com", "alice.alias@example.com"], slack_ids: { T_ACME: "U_ALICE" } },
  bob: { email: "bob@example.com", slack_ids: { T_ACME: "U_BOB" }, walkie_ids: { ch_ops: "Botley-Bob" } },
  carol: { admin: false, slack_ids: { T_ACME: "U_CAROL", T_OTHER: "U_CAROL_OTHER" } },
};

// ── resolvePerson ──

test("resolvePerson matches a Slack id only within the mapped workspace", () => {
  const hit = resolvePerson({ people }, { id: "U_ALICE" }, { workspace: "T_ACME" });
  assert.equal(hit.personId, "alice");
  assert.equal(hit.isAdmin, true);
  assert.equal(hit.matchedBy, "id");

  assert.equal(resolvePerson({ people }, { id: "U_ALICE" }, { workspace: "T_OTHER" }), null);
  assert.equal(resolvePerson({ people }, { id: "U_CAROL" }, { workspace: "T_OTHER" }), null);
  assert.equal(resolvePerson({ people }, { id: "U_CAROL_OTHER" }, { workspace: "T_OTHER" }).personId, "carol");
});

test("resolvePerson treats Slack ids as case-sensitive", () => {
  assert.equal(resolvePerson({ people }, { id: "u_alice" }, { workspace: "T_ACME" }), null);
});

test("resolvePerson ignores ids when no workspace is given", () => {
  assert.equal(resolvePerson({ people }, { id: "U_ALICE" }), null);
});

test("resolvePerson matches emails case-insensitively across aliases and the singular email field", () => {
  const primary = resolvePerson({ people }, { id: "U_UNKNOWN", email: "ALICE@example.COM" }, { workspace: "T_ACME" });
  assert.equal(primary.personId, "alice");
  assert.equal(primary.matchedBy, "email");

  assert.equal(resolvePerson({ people }, { email: "alice.alias@EXAMPLE.com" }).personId, "alice");
  assert.equal(resolvePerson({ people }, { email: "Bob@Example.com" }).personId, "bob");
});

test("resolvePerson only grants admin when admin is set on the matched person", () => {
  assert.equal(resolvePerson({ people }, { id: "U_BOB" }, { workspace: "T_ACME" }).isAdmin, false);
  assert.equal(resolvePerson({ people }, { id: "U_CAROL" }, { workspace: "T_ACME" }).isAdmin, false);
});

test("resolvePerson keeps platform id maps separate", () => {
  // Bob's Slack id announced as a walkie id must not match, and vice versa.
  assert.equal(resolvePerson({ people }, { id: "U_BOB" }, { workspace: "T_ACME", platform: "walkie" }), null);
  assert.equal(resolvePerson({ people }, { id: "Botley-Bob" }, { workspace: "ch_ops" }), null);
});

test("resolvePerson matches walkie ids case-insensitively", () => {
  const hit = resolvePerson({ people }, { id: "botley-bob" }, { workspace: "ch_ops", platform: "walkie" });
  assert.equal(hit.personId, "bob");
  assert.equal(hit.matchedBy, "id");
});

test("resolvePerson returns null for missing user info, missing config, or unmatched users", () => {
  assert.equal(resolvePerson({ people }, null, { workspace: "T_ACME" }), null);
  assert.equal(resolvePerson({ people }, {}, { workspace: "T_ACME" }), null);
  assert.equal(resolvePerson(null, { id: "U_ALICE", email: "alice@example.com" }, { workspace: "T_ACME" }), null);
  assert.equal(resolvePerson({ people }, { id: "U_NOBODY", email: "nobody@example.com" }, { workspace: "T_ACME" }), null);
});

test("resolvePerson does not match an empty id against an empty mapping", () => {
  const config = { people: { dana: { admin: true, slack_ids: { T_ACME: "" } } } };
  assert.equal(resolvePerson(config, { id: "" }, { workspace: "T_ACME" }), null);
});

test("resolvePerson skips reserved keys and malformed person entries", () => {
  const config = {
    people: {
      slack_users: { emails: ["eve@example.com"], admin: true },
      broken: "not-an-object",
      empty: null,
    },
  };
  assert.equal(resolvePerson(config, { email: "eve@example.com" }), null);
});

test("resolvePerson falls back to legacy admins by Slack id or email", () => {
  const config = { people: { admins: [null, { slack_id: "U_LEGACY", email: "Legacy@Example.com" }] } };

  const byId = resolvePerson(config, { id: "U_LEGACY" });
  assert.equal(byId.personId, null);
  assert.equal(byId.isAdmin, true);
  assert.equal(byId.matchedBy, "id-legacy");

  // Email matches never grant admin (spoofable profile field).
  const byEmail = resolvePerson(config, { email: "legacy@example.com" });
  assert.equal(byEmail.personId, null);
  assert.equal(byEmail.isAdmin, false);
  assert.equal(byEmail.matchedBy, "email-legacy");

  assert.equal(resolvePerson(config, { id: "U_OTHER", email: "other@example.com" }), null);
});

test("resolvePerson prefers a new-shape person over a legacy admin entry", () => {
  const config = {
    people: {
      bob: { emails: ["bob@example.com"] },
      admins: [{ email: "bob@example.com" }],
    },
  };
  const hit = resolvePerson(config, { email: "bob@example.com" });
  assert.equal(hit.personId, "bob");
  assert.equal(hit.isAdmin, false);
  assert.equal(hit.matchedBy, "email");
});

// ── resolveSlackUserProfile ──

test("resolveSlackUserProfile gives admins the admin profile over any workspace group", () => {
  const config = { people, acl: { workspaces: { T_ACME: { members: { alice: "chat" }, default_group: "guest" } } } };
  assert.deepEqual(resolveSlackUserProfile(config, { id: "U_ALICE" }, { workspace: "T_ACME" }), {
    permissionLevel: "admin",
    profileName: "admin",
    reason: "id_match",
    personId: "alice",
  });
  // Email match: identity resolves, but admin + explicit group membership
  // require the immutable id; defaults (default_group) still apply.
  const byEmail = resolveSlackUserProfile(config, { email: "alice@example.com" }, { workspace: "T_ACME" });
  assert.equal(byEmail.permissionLevel, "guest");
  assert.equal(byEmail.reason, "email_match");
});

test("resolveSlackUserProfile reports legacy admin matches as id or email matches", () => {
  const config = { people: { admins: [{ slack_id: "U_LEGACY", email: "legacy@example.com" }] } };
  assert.equal(resolveSlackUserProfile(config, { id: "U_LEGACY" }, { workspace: "T_ACME" }).reason, "id_match");
  // Email match resolves identity but grants no elevation.
  const byEmail = resolveSlackUserProfile(config, { email: "legacy@example.com" }, { workspace: "T_ACME" });
  assert.equal(byEmail.permissionLevel, "chat");
  assert.equal(byEmail.reason, "email_match");
});

test("resolveSlackUserProfile maps a known person to their explicit workspace group", () => {
  const config = { people, acl: { workspaces: { T_ACME: { members: { bob: "team" }, default_group: "guest" } } } };
  assert.deepEqual(resolveSlackUserProfile(config, { id: "U_BOB" }, { workspace: "T_ACME" }), {
    permissionLevel: "team",
    profileName: "team",
    reason: "id_match+ws_group",
    personId: "bob",
  });
});

test("resolveSlackUserProfile gives a known person without membership the workspace default group", () => {
  const config = { people, acl: { workspaces: { T_ACME: { members: { bob: "team" }, default_group: "guest" } } } };
  const r = resolveSlackUserProfile(config, { id: "U_CAROL" }, { workspace: "T_ACME" });
  assert.equal(r.permissionLevel, "guest");
  assert.equal(r.reason, "id_match");
  assert.equal(r.personId, "carol");
});

test("resolveSlackUserProfile gives a known person chat when the workspace has no ACL", () => {
  const r = resolveSlackUserProfile({ people }, { id: "U_BOB" }, { workspace: "T_ACME" });
  assert.deepEqual(r, { permissionLevel: "chat", profileName: "chat", reason: "id_match", personId: "bob" });
});

test("resolveSlackUserProfile maps slack_users.by_email to a named profile at chat level", () => {
  const config = { people: { slack_users: { by_email: { "guest@example.com": "support" } } } };
  assert.deepEqual(resolveSlackUserProfile(config, { id: "U_GUEST", email: "Guest@Example.com" }, { workspace: "T_ACME" }), {
    permissionLevel: "chat",
    profileName: "support",
    reason: "email_match",
    personId: null,
  });
});

test("resolveSlackUserProfile falls back to the workspace default, then chat, for strangers", () => {
  const config = { acl: { workspaces: { T_ACME: { default_group: "guest" } } } };
  const withDefault = resolveSlackUserProfile(config, { id: "U_STRANGER" }, { workspace: "T_ACME" });
  assert.equal(withDefault.permissionLevel, "guest");
  assert.equal(withDefault.reason, "default");
  assert.equal(withDefault.personId, null);

  assert.deepEqual(resolveSlackUserProfile(config, { id: "U_STRANGER" }, { workspace: "T_OTHER" }), {
    permissionLevel: "chat",
    profileName: "chat",
    reason: "default",
    personId: null,
  });
});

// ── getProfileDefinition ──

test("getProfileDefinition returns named profiles and falls back to chat defaults", () => {
  const admin = { tools: ["*"] };
  const chat = { tools: ["web"] };
  const support = { tools: ["web", "tickets"] };
  const config = { profiles: { defaults: { admin, chat }, named: { support } } };

  assert.equal(getProfileDefinition(config, "admin"), admin);
  assert.equal(getProfileDefinition(config, "chat"), chat);
  assert.equal(getProfileDefinition(config, "support"), support);
  assert.equal(getProfileDefinition(config, "unknown"), chat);
});

test("getProfileDefinition never falls back to another profile for a missing admin definition", () => {
  const config = { profiles: { defaults: { chat: { tools: ["web"] } }, named: { admin: { tools: ["*"] } } } };
  assert.equal(getProfileDefinition(config, "admin"), null);
  assert.equal(getProfileDefinition({}, "support"), null);
});

// ── email matches never grant admin or explicit membership (Botley) ──

test("email match resolves the person but never grants admin", () => {
  const config = { people: { alex: { admin: true, emails: ["alex@example.com"], slack_ids: { T1: "U1" } } } };
  const r = resolvePerson(config, { id: "U999", email: "alex@example.com" }, { workspace: "T1" });
  assert.equal(r.personId, "alex");
  assert.equal(r.isAdmin, false);
  assert.equal(r.matchedBy, "email");
});

test("legacy admins entry: id match grants admin, email match does not", () => {
  const config = { people: { admins: [{ slack_id: "U1", email: "alex@example.com" }] } };
  assert.equal(resolvePerson(config, { id: "U1", email: "alex@example.com" }, { workspace: "T" }).isAdmin, true);
  const byEmail = resolvePerson(config, { id: "U999", email: "alex@example.com" }, { workspace: "T" });
  assert.equal(byEmail.isAdmin, false);
  assert.equal(byEmail.matchedBy, "email-legacy");
});

test("email-matched admin person never inherits an explicit admin ws group", async () => {
  const { resolveSlackUserProfile } = await import("../src/config/resolve-profile.js");
  const config = {
    people: { alex: { admin: true, emails: ["alex@example.com"], slack_ids: { T1: "U1" } } },
    acl: { workspaces: { T1: { members: { alex: "admin" } } } },
  };
  const r = resolveSlackUserProfile(config, { id: "U999", email: "alex@example.com" }, { workspace: "T1" });
  assert.equal(r.permissionLevel, "chat");
});

test("walkie email match skips explicit group too", async () => {
  const { resolveWalkiePeerProfile } = await import("../src/config/resolve-profile.js");
  const config = {
    people: { pat: { emails: ["pat@example.com"], walkie_ids: { C1: "pat-peer" } } },
    acl: { workspaces: { C1: { members: { pat: "team" } } } },
  };
  const r = resolveWalkiePeerProfile(config, { id: "impostor", email: "pat@example.com" }, { workspace: "C1" });
  assert.notEqual(r.permissionLevel, "team");
  assert.equal(r.personId, "pat");
});
