// Jobs sit behind the `jobs` feature flag: off by default, so chats get no jobs tools or prompt section;
// installs that already have runs are grandfathered on.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "jobs-enabled-"));
process.env.DATA_DIR = dataDir;
delete process.env.STRANGER_AGENTS_FEATURES;
register("../scripts/test-ts-loader.mjs", import.meta.url);

// Bundled plugins load through require(), which the test loader doesn't provide; their load errors are noise here.
const quiet = console.error;
console.error = () => {};
const { jobsEnabled } = await import("../lib/jobs/enabled.ts");
const { getFeatureDefs, setFeatureOverride } = await import("../lib/features.ts");
const tools = await import("../lib/tools/index.ts");
const { applyFilters } = await import("../lib/plugins/hooks.ts");
const { getDb } = await import("../lib/db.ts");
const store = await import("../lib/jobs/store.ts");
console.error = quiet;

after(() => rmSync(dataDir, { recursive: true, force: true }));

getDb().prepare("INSERT INTO users (id, email, role) VALUES (1, 'admin@example.com', 'admin')").run();
const admin = { userId: 1, email: "admin@example.com", role: "admin", toolProfile: "admin", capabilities: [] };
const toolNames = () => Object.keys(tools.getToolsForProfile("admin", { user: admin } as never));
const jobsSection = () =>
  (applyFilters("system:promptSections", [], { user: { userId: 1 } }) as Array<{ id: string }>).some((s) => s.id === "jobs");

test("jobs is an experimental flag, off on an install with no runs", () => {
  const def = getFeatureDefs().find((f) => f.id === "jobs");
  assert.equal(def?.stage, "experimental");
  assert.equal(jobsEnabled(), false);
  assert.ok(!toolNames().includes("queueJob"));
  assert.equal(jobsSection(), false);
});

test("STRANGER_AGENTS_FEATURES=jobs or an admin override turns the tools and prompt section on", () => {
  process.env.STRANGER_AGENTS_FEATURES = "jobs";
  try {
    assert.equal(jobsEnabled(), true);
    assert.ok(toolNames().includes("queueJob"));
    assert.equal(jobsSection(), true);
  } finally {
    delete process.env.STRANGER_AGENTS_FEATURES;
  }
  assert.equal(jobsEnabled(), false);
  setFeatureOverride("jobs", true, "admin@example.com");
  assert.equal(jobsEnabled(), true);
  setFeatureOverride("jobs", null, "admin@example.com");
  assert.equal(jobsEnabled(), false);
});

test("an install that already has runs counts as using jobs (grandfathered on first sight)", () => {
  const def = getFeatureDefs().find((f) => f.id === "jobs")!;
  assert.equal(def.inUse?.(), false);
  store.insertRun(getDb(), { jobType: "exec:echo", input: {}, executor: "exec", requires: ["exec"] });
  assert.equal(def.inUse?.(), true);
});
