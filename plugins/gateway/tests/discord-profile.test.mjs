import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveDiscordUserProfile } from "../src/config/resolve-profile.js";

test("DISCORD_ADMIN_ID shortcut matches admin by immutable id", () => {
  const r = resolveDiscordUserProfile({}, { id: "999" }, { workspace: "g1", adminId: "999" });
  assert.equal(r.permissionLevel, "admin");
  assert.equal(r.reason, "id_match");
});

test("unknown user falls back to chat tier", () => {
  const r = resolveDiscordUserProfile({}, { id: "111" }, { workspace: "g1", adminId: "999" });
  assert.equal(r.permissionLevel, "chat");
  assert.equal(r.reason, "default");
});

test("people.* discord_ids global scope resolves admin", () => {
  const config = { people: { alex: { admin: true, discord_ids: { global: "555" } } } };
  const r = resolveDiscordUserProfile(config, { id: "555" }, { workspace: "g1" });
  assert.equal(r.permissionLevel, "admin");
  assert.equal(r.personId, "alex");
});

test("people.* non-admin maps to workspace ACL group when present", () => {
  const config = {
    people: { pat: { discord_ids: { global: "777" } } },
    acl: { workspaces: { g1: { members: { pat: "team" } } } },
  };
  const r = resolveDiscordUserProfile(config, { id: "777" }, { workspace: "g1" });
  assert.equal(r.permissionLevel, "team");
  assert.equal(r.profileName, "team");
  assert.equal(r.personId, "pat");
});

test("workspace default_group applies to unmatched users", () => {
  const config = { acl: { workspaces: { g1: { default_group: "team" } } } };
  const r = resolveDiscordUserProfile(config, { id: "222" }, { workspace: "g1" });
  assert.equal(r.permissionLevel, "team");
  assert.equal(r.reason, "default");
});
