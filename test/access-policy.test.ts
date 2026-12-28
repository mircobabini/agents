import assert from "node:assert/strict";
import test from "node:test";
import {
  decideFolderAccess,
  isEffectivelyInvited,
  isOutsideAllowedDomains,
  parseAllowedDomains,
  shouldAutoRecall,
} from "../lib/access-policy.ts";

const allowed = parseAllowedDomains(" Acme.com, botley.example ,");

test("parseAllowedDomains lowercases, trims and drops empties", () => {
  assert.deepEqual(allowed, ["acme.com", "botley.example"]);
  assert.deepEqual(parseAllowedDomains(""), []);
  assert.deepEqual(parseAllowedDomains(undefined), []);
});

test("isOutsideAllowedDomains: allowlisted domains are inside, case-insensitive", () => {
  assert.equal(isOutsideAllowedDomains("pat@acme.com", allowed), false);
  assert.equal(isOutsideAllowedDomains("Pat@ACME.com", allowed), false);
  assert.equal(isOutsideAllowedDomains("sam@botley.example", allowed), false);
});

test("isOutsideAllowedDomains: other domains and lookalikes are outside", () => {
  assert.equal(isOutsideAllowedDomains("guest@example.com", allowed), true);
  assert.equal(isOutsideAllowedDomains("guest@sub.acme.com", allowed), true);
  assert.equal(isOutsideAllowedDomains("guest@acme.com.evil.example", allowed), true);
  assert.equal(isOutsideAllowedDomains("no-at-sign", allowed), true);
});

test("isEffectivelyInvited: a teammate on an allowed domain is never an outsider", () => {
  assert.equal(isEffectivelyInvited(1, "pat@acme.com", allowed), false);
  assert.equal(isEffectivelyInvited(1, "guest@example.com", allowed), true);
  assert.equal(isEffectivelyInvited(0, "guest@example.com", allowed), false);
  assert.equal(isEffectivelyInvited(undefined, "guest@example.com", allowed), false);
  assert.equal(isEffectivelyInvited(1, "guest@example.com", []), false);
});

const member = { userId: 2, role: "member" };
const admin = { userId: 1, role: "admin" };
const notInvited = () => false;
const invited = () => true;
const sharedAgent = { scope: "shared", ownerId: null, sharedWith: [] };
const personal = { scope: "user", ownerId: 2, sharedWith: [7] };

test("decideFolderAccess: no session sees nothing", () => {
  assert.equal(decideFolderAccess(sharedAgent, null, notInvited), "none");
  assert.equal(decideFolderAccess(personal, undefined, notInvited), "none");
});

test("decideFolderAccess: admins write everything, invited or not", () => {
  assert.equal(decideFolderAccess(personal, admin, invited), "write");
  assert.equal(decideFolderAccess(sharedAgent, admin, invited), "write");
});

test("decideFolderAccess: shared-scope folders are writable by members, read-only for invitees", () => {
  assert.equal(decideFolderAccess(sharedAgent, member, notInvited), "write");
  assert.equal(decideFolderAccess(sharedAgent, { userId: 7, role: "member" }, invited), "read");
});

test("decideFolderAccess: user-scoped folders — owner writes, sharedWith reads, others none", () => {
  assert.equal(decideFolderAccess(personal, member, notInvited), "write");
  assert.equal(decideFolderAccess(personal, { userId: 7, role: "member" }, invited), "read");
  assert.equal(decideFolderAccess(personal, { userId: 7, role: "member" }, notInvited), "read");
  assert.equal(decideFolderAccess(personal, { userId: 9, role: "member" }, notInvited), "none");
  assert.equal(decideFolderAccess({ scope: "user", ownerId: 2 }, { userId: 9, role: "member" }, notInvited), "none");
});

test("decideFolderAccess: invited lookup is skipped when it can't matter", () => {
  let calls = 0;
  const counting = () => {
    calls++;
    return true;
  };
  decideFolderAccess(personal, member, counting);
  decideFolderAccess(personal, admin, counting);
  assert.equal(calls, 0);
});

test("shouldAutoRecall: withheld only from non-admin invitees", () => {
  assert.equal(shouldAutoRecall({ role: "member" }, invited), false);
  assert.equal(shouldAutoRecall({ role: "member" }, notInvited), true);
  assert.equal(shouldAutoRecall({ role: "admin" }, invited), true);
  assert.equal(shouldAutoRecall(undefined, invited), true);
});
