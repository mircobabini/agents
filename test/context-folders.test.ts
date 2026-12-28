// Agent folders (lib/context.ts): who can see a personal agent, meta.json parsing, selection, and saves.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ContextModule from "../lib/context";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "context-folders-"));
process.env.DATA_DIR = dataDir;
process.env.GOOGLE_ALLOWED_DOMAINS = "acme.com";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const ctx: typeof ContextModule = await import("../lib/context" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
const addUser = (id: number, email: string, role: string, invited = 0) =>
  db.prepare("INSERT INTO users (id, email, name, role, tool_profile, invited) VALUES (?, ?, ?, ?, 'team', ?)")
    .run(id, email, email.split("@")[0], role, invited);
addUser(1, "admin@acme.com", "admin");
addUser(2, "pat@acme.com", "member");
addUser(3, "sam@acme.com", "member");
addUser(4, "guest@example.com", "member", 1);
addUser(5, "lee@acme.com", "member", 1); // flagged invited but on an allowed domain

const agentsDir = join(dataDir, "context", "agents");
const agent = (id: string, identity: string, soul = `# ${id} soul\n\nValues.\n`) => {
  ctx.saveFolderFile("agents", id, "identity", id, identity);
  ctx.saveFolderFile("agents", id, "soul", `${id} soul`, soul);
};
const rawMeta = (id: string, json: string) => writeFileSync(join(agentsDir, id, "meta.json"), json);
const visible = (userId?: number) => ctx.getFolders("agents", userId).map((f) => f.id).sort();

agent("helper", "# Helper\n\n- **Entity:** Shared team helper\n");
agent("pats-agent", "# Pat's agent\n\nPAT-PRIVATE identity\n");
ctx.writeFolderMeta("agents", "pats-agent", { scope: "user", ownerId: 2, sharedWith: [3] });
agent("sams-agent", "# Sam's agent\n\nSAM-PRIVATE identity\n", "SAM-PRIVATE soul\n");
ctx.writeFolderMeta("agents", "sams-agent", { scope: "user", ownerId: 3 });

test("getSections falls back to the single agents section and drops retired ones from sections.json", () => {
  assert.deepEqual(ctx.getSections().map((s) => s.id), ["agents"]);
  const path = join(dataDir, "context", "sections.json");
  writeFileSync(path, JSON.stringify([{ id: "skills", name: "Skills", mode: "multi", position: 1 }, { id: "agents", name: "Agents", mode: "select-one", structure: "folders", position: 2 }]));
  assert.deepEqual(ctx.getSections().map((s) => s.id), ["agents"]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf-8")).map((s: { id: string }) => s.id), ["agents"]);
  writeFileSync(path, "{not json");
  assert.deepEqual(ctx.getSections().map((s) => s.id), ["agents"]);
});

test("getFolders: personal agents show only to their owner and share list; system callers see all", () => {
  assert.deepEqual(visible(), ["helper", "pats-agent", "sams-agent"]);
  assert.deepEqual(visible(1), ["helper"], "admins get no listing bypass for other people's personal agents");
  assert.deepEqual(visible(2), ["helper", "pats-agent"]);
  assert.deepEqual(visible(3), ["helper", "pats-agent", "sams-agent"]);
  assert.deepEqual(visible(4), ["helper"]);
});

test("getFolders reports scope, owner, tagline and token totals from disk", () => {
  const helper = ctx.getFolders("agents").find((f) => f.id === "helper")!;
  assert.equal(helper.scope, "shared");
  assert.equal(helper.ownerId, null);
  assert.equal(helper.tagline, "Shared team helper");
  assert.deepEqual(helper.files.map((f) => f.id).sort(), ["identity", "soul"]);
  assert.equal(helper.totalTokens, helper.files.reduce((n, f) => n + f.tokens, 0));
  assert.ok(!("content" in helper.files[0]), "listing never carries file bodies");
  const pats = ctx.getFolders("agents", 2).find((f) => f.id === "pats-agent")!;
  assert.deepEqual([pats.scope, pats.ownerId, pats.sharedWith], ["user", 2, [3]]);
  assert.deepEqual(ctx.getFolders("skills"), [], "unknown section lists nothing");
});

test("readFolderMeta fails closed on a hand-edited or corrupt meta.json", () => {
  mkdirSync(join(agentsDir, "odd"), { recursive: true });
  rawMeta("odd", "{not json");
  assert.deepEqual(ctx.readFolderMeta("agents", "odd"), { scope: "shared", ownerId: null, sharedWith: [] });
  rawMeta("odd", JSON.stringify({ scope: "everyone", ownerId: 2 }));
  assert.equal(ctx.readFolderMeta("agents", "odd").scope, "shared");
  rawMeta("odd", JSON.stringify({ scope: "user", ownerId: "2", sharedWith: [4, "3", 2.5, null, 5] }));
  assert.deepEqual(ctx.readFolderMeta("agents", "odd"), { scope: "user", ownerId: null, sharedWith: [4, 5] });
  assert.deepEqual(visible(2).includes("odd"), false, "a string ownerId doesn't match the numeric owner");
  assert.deepEqual(visible(4).includes("odd"), true);
  assert.deepEqual(ctx.readFolderMeta("nope", "odd"), { scope: "shared", ownerId: null, sharedWith: [] });
  rmSync(join(agentsDir, "odd"), { recursive: true });
});

test("writeFolderMeta merges partial updates and clears owner and shares when made shared", () => {
  ctx.saveFolderFile("agents", "temp", "identity", "Temp", "# Temp\n");
  assert.deepEqual(ctx.writeFolderMeta("agents", "temp", { scope: "user", ownerId: 2 }), { scope: "user", ownerId: 2, sharedWith: [] });
  assert.deepEqual(ctx.writeFolderMeta("agents", "temp", { sharedWith: [3] }), { scope: "user", ownerId: 2, sharedWith: [3] });
  assert.deepEqual(ctx.writeFolderMeta("agents", "temp", { scope: "shared" }), { scope: "shared", ownerId: null, sharedWith: [] });
  assert.deepEqual(ctx.readFolderMeta("agents", "temp"), { scope: "shared", ownerId: null, sharedWith: [] });
  assert.throws(() => ctx.writeFolderMeta("skills", "temp", { scope: "user" }), /Section not found/);
  assert.equal(ctx.deleteFolder("agents", "temp"), true);
  assert.equal(ctx.deleteFolder("agents", "temp"), false);
});

test("folderAccess reads the folder's meta and the caller's invited status from the database", () => {
  assert.equal(ctx.folderAccess("agents", "helper", null), "none");
  assert.equal(ctx.folderAccess("agents", "sams-agent", { userId: 1, role: "admin" }), "write");
  assert.equal(ctx.folderAccess("agents", "sams-agent", { userId: 3, role: "member" }), "write");
  assert.equal(ctx.folderAccess("agents", "pats-agent", { userId: 3, role: "member" }), "read");
  assert.equal(ctx.folderAccess("agents", "sams-agent", { userId: 2, role: "member" }), "none");
  assert.equal(ctx.folderAccess("agents", "helper", { userId: 2, role: "member" }), "write");
  assert.equal(ctx.folderAccess("agents", "helper", { userId: 4, role: "member" }), "read");
  assert.equal(ctx.folderAccess("agents", "helper", { userId: 5, role: "member" }), "write");
});

test("isInvitedUser: invited flag counts only outside the allowed domains; unknown users aren't invited", () => {
  assert.equal(ctx.isInvitedUser(4), true);
  assert.equal(ctx.isInvitedUser(5), false);
  assert.equal(ctx.isInvitedUser(2), false);
  assert.equal(ctx.isInvitedUser(999), false);
});

test("isSafePathSegment accepts plain ids and rejects traversal, separators and odd names", () => {
  for (const ok of ["helper", "a.b_c-1", "A9", "x".repeat(128)]) assert.equal(ctx.isSafePathSegment(ok), true, ok);
  for (const bad of ["", ".", "..", "../helper", "a/b", "a\\b", ".hidden", "-flag", "a..b", "x".repeat(129), "café", "a b", "a\0b", "helper\n"]) {
    assert.equal(ctx.isSafePathSegment(bad), false, JSON.stringify(bad));
  }
});

test("assembleContext never loads someone else's personal agent through an agentSlug", () => {
  const leak = ctx.assembleContext(2, "sams-agent");
  assert.equal(leak.identity, null);
  assert.equal(leak.soul, null);
  assert.equal(leak.totalTokens, 0);

  const own = ctx.assembleContext(3, "sams-agent");
  assert.match(own.identity!, /SAM-PRIVATE identity/);
  assert.match(own.soul!, /SAM-PRIVATE soul/);
  assert.ok(!own.identity!.startsWith("---"), "frontmatter is stripped");
  assert.equal(own.totalTokens, ctx.estimateTokens(own.identity!) + ctx.estimateTokens(own.soul!));

  assert.match(ctx.assembleContext(3, "pats-agent").identity!, /PAT-PRIVATE/, "a share-list member can load it");
});

test("selectFile per user is stored in the database and falls back for an unusable agentSlug", () => {
  const before = readFileSync(join(agentsDir, "helper", "identity.md"), "utf-8");
  ctx.selectFile("agents", "helper", 2);
  ctx.selectFile("agents", "sams-agent", 3);
  assert.equal(readFileSync(join(agentsDir, "helper", "identity.md"), "utf-8"), before, "per-user selection leaves files alone");
  assert.deepEqual(ctx.getFolders("agents", 2).filter((f) => f.selected).map((f) => f.id), ["helper"]);
  assert.deepEqual(ctx.getFolders("agents", 3).filter((f) => f.selected).map((f) => f.id), ["sams-agent"]);
  assert.equal(ctx.getFolders("agents", 2)[0].id, "helper", "the selected folder sorts first");

  assert.match(ctx.assembleContext(2, "sams-agent").identity!, /Shared team helper/, "falls back to the caller's own selection");
  assert.match(ctx.assembleContext(2, "missing").identity!, /Shared team helper/);
  assert.match(ctx.assembleContext(2).identity!, /Shared team helper/);

  ctx.selectFile("agents", "pats-agent", 2);
  assert.deepEqual(ctx.getFolders("agents", 2).filter((f) => f.selected).map((f) => f.id), ["pats-agent"], "select-one: the old pick is cleared");
});

test("selectFile without a user flips selected: true in frontmatter across folders", () => {
  ctx.selectFile("agents", "helper");
  assert.deepEqual(ctx.getFolders("agents").filter((f) => f.selected).map((f) => f.id), ["helper"]);
  assert.match(readFileSync(join(agentsDir, "helper", "soul.md"), "utf-8"), /^selected: true$/m);
  ctx.selectFile("agents", "sams-agent");
  assert.deepEqual(ctx.getFolders("agents").filter((f) => f.selected).map((f) => f.id), ["sams-agent"]);
  assert.doesNotMatch(readFileSync(join(agentsDir, "helper", "soul.md"), "utf-8"), /^selected:/m);
  assert.deepEqual(ctx.getFolders("agents", 4).filter((f) => f.selected).map((f) => f.id), [], "a hidden global pick isn't surfaced to others");
});

test("getContextSummary lists only visible folders and counts tokens for the caller's selection", () => {
  const summary = ctx.getContextSummary(2);
  assert.deepEqual(summary.sections.map((s) => s.id), ["agents"]);
  assert.deepEqual(summary.files, { agents: [] });
  assert.deepEqual(summary.folders.agents.map((f) => f.id).sort(), ["helper", "pats-agent"]);
  const pats = summary.folders.agents.find((f) => f.id === "pats-agent")!;
  assert.equal(summary.totalTokens, pats.totalTokens);
  assert.equal(ctx.getContextSummary(4).totalTokens, 0, "no selection, no tokens");
});

test("saveFolderFile keeps unknown frontmatter keys and can't be used to inject new ones", () => {
  const path = join(agentsDir, "helper", "identity.md");
  writeFileSync(path, "---\nname: Helper\nfeeds: enabled\nloadPolicy: always\ntokens: 3\n---\n# Helper\n");
  const saved = ctx.saveFolderFile("agents", "helper", "identity", "Helper\nselected: true\nfeeds: off", "# Helper v2\n", {
    emoji: "🤖\nscope: user",
  });
  assert.deepEqual(saved.extraFrontmatter, { feeds: "enabled" });
  const reread = ctx.getFolderFile("agents", "helper", "identity")!;
  assert.equal(reread.name, "Helper selected: true feeds: off");
  assert.equal(reread.selected, false);
  assert.equal(reread.emoji, "🤖 scope: user");
  assert.deepEqual(reread.extraFrontmatter, { feeds: "enabled" });
  assert.equal(reread.content, "# Helper v2\n");
  assert.equal(ctx.getFolderFile("agents", "helper", "missing"), null);
  assert.equal(ctx.getFolderFile("skills", "helper", "identity"), null);
});
