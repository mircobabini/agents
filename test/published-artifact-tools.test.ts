// Built-in chat tools for published artifacts: member own-bundle + own-thread access and admin full access.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as DbModule from "../lib/db";
import type * as ToolsModule from "../lib/tools/published-artifacts";

const dataDir = mkdtempSync(join(tmpdir(), "published-artifact-tools-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-published-artifact-tools-012345";
process.env.GOOGLE_ALLOWED_DOMAINS = "example.com";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { getDb, createThread, upsertArtifactByPath }: typeof DbModule = await import("../lib/db" + ".ts");
const { createPublishedArtifactTools }: typeof ToolsModule = await import("../lib/tools/published-artifacts" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)").run(
  1,
  "admin@example.com",
  "Admin",
  "admin",
  "admin",
  "[]",
);
db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)").run(
  2,
  "sam@example.com",
  "Sam",
  "member",
  "team",
  "[]",
);
db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)").run(
  3,
  "pat@example.com",
  "Pat",
  "member",
  "team",
  "[]",
);
db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities, invited) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
  4,
  "outsider@external.example",
  "Outsider",
  "member",
  "chat",
  "[]",
  1,
);

type ToolExec<T = Record<string, unknown>> = { execute: (args: T) => Promise<Record<string, unknown>> };

test("member can publish private/public, update, republish, and delete own bundles via chat tools", async () => {
  const samThread = createThread({ title: "Sam Chat", userId: 2 });
  upsertArtifactByPath(samThread.id, "report.html", {
    title: "Sam Report",
    content: "<h1>v1</h1>",
    isPrimary: true,
  });

  const samTools = createPublishedArtifactTools({
    threadId: samThread.id,
    user: { userId: 2, email: "sam@example.com", role: "member", capabilities: [] },
  });

  const pub = await (samTools.publishArtifact as unknown as ToolExec).execute({});
  assert.equal(pub.ok, true);
  assert.equal(pub.visibility, "private");
  const code = pub.shortCode as string;

  const updVis = await (samTools.updatePublishedArtifact as unknown as ToolExec).execute({
    shortCode: code,
    visibility: "public",
    paths: { "report.html": "<h1>v2</h1>" },
  });
  assert.equal(updVis.ok, true);
  assert.equal(updVis.visibility, "public");

  upsertArtifactByPath(samThread.id, "report.html", {
    title: "Sam Report",
    content: "<h1>v3</h1>",
    isPrimary: true,
  });
  const repub = await (samTools.updatePublishedArtifact as unknown as ToolExec).execute({
    shortCode: code,
    republish: true,
  });
  assert.equal(repub.ok, true);

  const samThread2 = createThread({ title: "Sam Public 2", userId: 2 });
  upsertArtifactByPath(samThread2.id, "index.html", { title: "Public", content: "<h1>Pub</h1>" });
  const pub2 = await (createPublishedArtifactTools({
    threadId: samThread2.id,
    user: { userId: 2, email: "sam@example.com", role: "member", capabilities: [] },
  }).publishArtifact as unknown as ToolExec).execute({ visibility: "public" });
  assert.equal(pub2.ok, true);
  assert.equal(pub2.visibility, "public");

  const del = await (samTools.deletePublishedArtifact as unknown as ToolExec).execute({ shortCode: code });
  assert.equal(del.ok, true);
});

test("member cannot publish from another user's thread or mutate another user's bundle, while admin can", async () => {
  const kimThread = createThread({ title: "Pat Chat", userId: 3 });
  upsertArtifactByPath(kimThread.id, "notes.html", { title: "Pat Notes", content: "<h1>Pat</h1>" });

  const kimTools = createPublishedArtifactTools({
    threadId: kimThread.id,
    user: { userId: 3, email: "pat@example.com", role: "member", capabilities: [] },
  });
  const kimPub = await (kimTools.publishArtifact as unknown as ToolExec).execute({ visibility: "private" });
  assert.equal(kimPub.ok, true);
  const kimCode = kimPub.shortCode as string;

  const samOnKimThread = createPublishedArtifactTools({
    threadId: kimThread.id,
    user: { userId: 2, email: "sam@example.com", role: "member", capabilities: [] },
  });
  const crossPub = await (samOnKimThread.publishArtifact as unknown as ToolExec).execute({});
  assert.equal(crossPub.ok, false);

  const crossUpd = await (samOnKimThread.updatePublishedArtifact as unknown as ToolExec).execute({
    shortCode: kimCode,
    title: "Hijack",
  });
  assert.equal(crossUpd.ok, false);

  const crossDel = await (samOnKimThread.deletePublishedArtifact as unknown as ToolExec).execute({
    shortCode: kimCode,
  });
  assert.equal(crossDel.ok, false);

  // Admin can update and delete Pat's bundle
  const adminTools = createPublishedArtifactTools({
    threadId: kimThread.id,
    user: { userId: 1, email: "admin@example.com", role: "admin", capabilities: [] },
  });
  const adminUpd = await (adminTools.updatePublishedArtifact as unknown as ToolExec).execute({
    shortCode: kimCode,
    visibility: "public",
  });
  assert.equal(adminUpd.ok, true);
  assert.equal(adminUpd.visibility, "public");

  const adminDel = await (adminTools.deletePublishedArtifact as unknown as ToolExec).execute({
    shortCode: kimCode,
  });
  assert.equal(adminDel.ok, true);
});

test("resolveToolUser rejects missing userId and invited outside collaborators", async () => {
  const samThread = createThread({ title: "No UserId", userId: 2 });
  upsertArtifactByPath(samThread.id, "case.html", { title: "Case", content: "<h1>Case</h1>" });

  const missingIdTools = createPublishedArtifactTools({
    threadId: samThread.id,
    user: { email: "sam@example.com", role: "member" },
  });
  const missingRes = await (missingIdTools.publishArtifact as unknown as ToolExec).execute({});
  assert.equal(missingRes.ok, false);

  const outsiderThread = createThread({ title: "Outsider Chat", userId: 4 });
  upsertArtifactByPath(outsiderThread.id, "out.html", { title: "Out", content: "<h1>Out</h1>" });
  const outsiderTools = createPublishedArtifactTools({
    threadId: outsiderThread.id,
    user: { userId: 4, email: "outsider@external.example", role: "member" },
  });
  const outPriv = await (outsiderTools.publishArtifact as unknown as ToolExec).execute({ visibility: "private" });
  assert.equal(outPriv.ok, false);
  const outPub = await (outsiderTools.publishArtifact as unknown as ToolExec).execute({ visibility: "public" });
  assert.equal(outPub.ok, false);

  const samTools = createPublishedArtifactTools({
    threadId: samThread.id,
    user: { userId: 2, email: "sam@example.com", role: "member" },
  });
  const samPub = await (samTools.publishArtifact as unknown as ToolExec).execute({});
  assert.equal(samPub.ok, true);
  const code = samPub.shortCode as string;

  const outUpd = await (outsiderTools.updatePublishedArtifact as unknown as ToolExec).execute({
    shortCode: code,
    title: "Nope",
  });
  assert.equal(outUpd.ok, false);
  const outDel = await (outsiderTools.deletePublishedArtifact as unknown as ToolExec).execute({
    shortCode: code,
  });
  assert.equal(outDel.ok, false);

  const cleanup = await (samTools.deletePublishedArtifact as unknown as ToolExec).execute({ shortCode: code });
  assert.equal(cleanup.ok, true);
});
