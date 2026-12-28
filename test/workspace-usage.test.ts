// Chooser order (usage counts) and hidden templates in lib/workspaces.ts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as WorkspacesModule from "../lib/workspaces";
import type * as DbModule from "../lib/db";

const tmp = mkdtempSync(join(tmpdir(), "ws-usage-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(join(process.env.DATA_DIR, "workspaces", "templates"), { recursive: true });
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { createLinkedWorkspace, listWorkspaceSources, listTemplates, loadTemplate, workspaceUsageCounts }: typeof WorkspacesModule =
  await import("../lib/workspaces" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");

after(() => rmSync(tmp, { recursive: true, force: true }));

const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
let threadSeq = 0;
function addThreads(workspaceId: string | null, count: number, updatedAt: string) {
  const insert = getDb().prepare("INSERT INTO threads (id, title, workspace_id, created_at, updated_at) VALUES (?, 't', ?, ?, ?)");
  for (let i = 0; i < count; i++) insert.run(`t${++threadSeq}`, workspaceId, updatedAt, updatedAt);
}

function linked(name: string) {
  const dir = join(tmp, name.toLowerCase().replace(/\W+/g, "-"));
  mkdirSync(dir, { recursive: true });
  return createLinkedWorkspace({ name, rootPath: dir });
}

test("sources sort by 90-day usage, then all-time, then name; Limited Chat counts unassigned threads", () => {
  const busy = linked("Busy");
  const oldHeavy = linked("Old Heavy");
  const oldLight = linked("Old Light");
  linked("Alpha Unused");
  linked("Beta Unused");

  addThreads(busy.id, 3, daysAgo(1));
  addThreads(oldHeavy.id, 5, daysAgo(200));
  addThreads(oldLight.id, 1, daysAgo(200));
  addThreads(null, 2, daysAgo(5));
  addThreads(null, 4, daysAgo(120));

  const usage = workspaceUsageCounts();
  assert.deepEqual(usage.get(""), { usageCount: 2, usageTotal: 6 });
  assert.deepEqual(usage.get(busy.id), { usageCount: 3, usageTotal: 3 });
  assert.deepEqual(usage.get(oldHeavy.id), { usageCount: 0, usageTotal: 5 });

  // Plugin templates bundled in the repo also list; this test covers linked + Limited Chat only.
  const names = listWorkspaceSources({ usage }).filter((s) => s.kind !== "manifest").map((s) => s.name);
  assert.deepEqual(names, ["Busy", "Limited Chat", "Old Heavy", "Old Light", "Alpha Unused", "Beta Unused"]);
});

test("hidden templates leave the listing but still load by slug", () => {
  const dir = join(process.env.DATA_DIR!, "workspaces", "templates");
  writeFileSync(join(dir, "shown.md"), "---\nname: Shown\ndescription: d\n---\nbody\n");
  writeFileSync(join(dir, "gone.md"), "---\nname: Gone\ndescription: d\nhidden: true\n---\nbody\n");

  const slugs = listTemplates().map((m) => m.slug);
  assert.ok(slugs.includes("shown"));
  assert.ok(!slugs.includes("gone"));
  assert.equal(loadTemplate("gone")?.frontmatter.name, "Gone");
  assert.ok(!listWorkspaceSources().some((s) => s.manifest_id === "gone"));
});
