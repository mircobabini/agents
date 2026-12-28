// Tool requirements (lib/tools/requirements.ts): hide tools whose config is missing, report it to admins.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as RequirementsModule from "../lib/tools/requirements";

const dataDir = mkdtempSync(join(tmpdir(), "tool-requirements-"));
const binDir = mkdtempSync(join(tmpdir(), "tool-requirements-bin-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-tool-requirements-0123456789";
process.env.AUTH_MODE = "magic-link";
register("../scripts/test-ts-loader.mjs", import.meta.url);
register(
  "data:text/javascript," +
    encodeURIComponent(
      'export const resolve = (s, c, next) => next(s === "next/headers" ? "next/headers.js" : s, c);',
    ),
);

const req: typeof RequirementsModule = await import("../lib/tools/requirements" + ".ts");
const { addFilter } = await import("../lib/plugins/hooks" + ".ts");
const { readingUrlsRule } = await import("../lib/system-prompt" + ".ts");
const { generateApiKey } = await import("../lib/api-auth" + ".ts");
const { getDb } = await import("../lib/db" + ".ts");
const healthToolsRoute = await import("../app/api/health/tools/route" + ".ts");

const ORIGINAL_PATH = process.env.PATH;
const SECRET_VALUE = "sk-test-do-not-print-0123456789";

// Plugin-declared requirements, registered once like a plugin's register() would.
addFilter("tools:requirements", (list: unknown[]) => [
  ...list,
  { id: "example-api", label: "Example API", plugin: "example", tools: ["exampleSearch", "exampleRead"], env: ["EXAMPLE_TEST_API_KEY"], hint: "Set EXAMPLE_TEST_API_KEY." },
  { id: "example-own-check", label: "Example own check", plugin: "example", tools: ["exampleWrite"], missing: () => (globalThis as { exampleWriteMissing?: string[] }).exampleWriteMissing ?? [] },
  { id: "example-throws", label: "Example throwing check", plugin: "example", tools: ["exampleBroken"], missing: () => { throw new Error(`fetch https://user:${SECRET_VALUE}@example.test failed`); } },
  { label: "malformed: no id", tools: ["shouldNotMatter"] },
  { id: "malformed-env", label: "bad env", tools: ["shouldNotMatter"], env: {} },
  { id: "malformed-bins", label: "bad bins", tools: ["shouldNotMatter"], bins: [null] },
  { id: "malformed-missing", label: "bad missing", tools: ["shouldNotMatter"], missing: "nope" },
  null,
]);

const fakeTools = () => ({
  readUrl: { description: "read" },
  webFetch: { description: "fetch" },
  exampleSearch: { description: "s" },
  exampleRead: { description: "r" },
  exampleWrite: { description: "w" },
  exampleBroken: { description: "b" },
  shouldNotMatter: { description: "kept" },
});

function installFakeReadUrl() {
  const bin = join(binDir, "read-url");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
}

beforeEach(() => {
  process.env.PATH = "/nonexistent-tool-requirements";
  delete process.env.EXAMPLE_TEST_API_KEY;
  (globalThis as { exampleWriteMissing?: string[] }).exampleWriteMissing = [];
  req.resetToolRequirementCache();
});

after(() => {
  process.env.PATH = ORIGINAL_PATH;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test("findOnPath finds only executable files", () => {
  const plain = join(binDir, "not-executable");
  writeFileSync(plain, "x");
  chmodSync(plain, 0o644);
  installFakeReadUrl();
  assert.equal(req.findOnPath("read-url", binDir), true);
  assert.equal(req.findOnPath("not-executable", binDir), false);
  assert.equal(req.findOnPath("read-url", ""), false);
  assert.equal(req.findOnPath("read-url", `/nope:${binDir}`), true);
});

test("unconfigured tools are hidden; everything else passes through", () => {
  const out = req.hideUnconfiguredTools(fakeTools());
  assert.deepEqual(Object.keys(out).sort(), ["exampleWrite", "shouldNotMatter", "webFetch"]);
});

test("tools come back once their config is present", () => {
  installFakeReadUrl();
  process.env.PATH = binDir;
  process.env.EXAMPLE_TEST_API_KEY = SECRET_VALUE;
  const out = req.hideUnconfiguredTools(fakeTools());
  assert.deepEqual(Object.keys(out).sort(), ["exampleRead", "exampleSearch", "exampleWrite", "readUrl", "shouldNotMatter", "webFetch"]);
});

test("a whitespace-only env var counts as missing", () => {
  process.env.EXAMPLE_TEST_API_KEY = "   ";
  assert.equal(req.isToolConfigured("exampleSearch"), false);
});

test("a plugin's own missing() check hides its tools and names what's missing", () => {
  (globalThis as { exampleWriteMissing?: string[] }).exampleWriteMissing = ["EXAMPLE_WRITE_TOKEN (env or ~/.env)"];
  const status = req.evaluateToolRequirements().find((s) => s.id === "example-own-check");
  assert.equal(status?.ok, false);
  assert.deepEqual(status?.missing, ["EXAMPLE_WRITE_TOKEN (env or ~/.env)"]);
  assert.equal("exampleWrite" in req.hideUnconfiguredTools(fakeTools()), false);
});

test("a throwing check fails closed with a fixed message, never the error text", () => {
  const statuses = req.evaluateToolRequirements();
  const status = statuses.find((s) => s.id === "example-throws");
  assert.equal(status?.ok, false);
  assert.deepEqual(status?.missing, ["check failed"]);
  assert.ok(!JSON.stringify(statuses).includes(SECRET_VALUE));
  assert.ok(!req.toolRequirementWarnings(statuses).join("\n").includes(SECRET_VALUE));
});

test("malformed optional fields drop the entry instead of throwing", () => {
  const ids = req.evaluateToolRequirements().map((s) => s.id);
  for (const bad of ["malformed-env", "malformed-bins", "malformed-missing"]) assert.ok(!ids.includes(bad), bad);
  assert.ok("shouldNotMatter" in req.hideUnconfiguredTools(fakeTools()));
});

test("statuses are cached until fresh: true", () => {
  assert.equal(req.isToolConfigured("readUrl"), false);
  installFakeReadUrl();
  process.env.PATH = binDir;
  assert.equal(req.isToolConfigured("readUrl"), false, "cached result within the TTL");
  req.evaluateToolRequirements({ fresh: true });
  assert.equal(req.isToolConfigured("readUrl"), true);
});

test("admin warnings name missing config, never values", () => {
  process.env.EXAMPLE_TEST_API_KEY = SECRET_VALUE;
  const warnings = req.toolRequirementWarnings(req.evaluateToolRequirements({ fresh: true }));
  assert.ok(warnings.some((w) => w.startsWith("Hidden tools: readUrl (Read URL (read-url CLI)). Missing read-url (not on PATH).")));
  assert.ok(!warnings.some((w) => w.includes("exampleSearch")), "configured requirement has no warning");
  assert.ok(!JSON.stringify(req.evaluateToolRequirements()).includes(SECRET_VALUE));
});

test("the URL-reading prompt rule only names readUrl when it is configured", () => {
  assert.match(readingUrlsRule(), /call `read_url` when it is in your tool set, otherwise `webFetch`/);
  assert.doesNotMatch(readingUrlsRule(), /`readUrl`/);
  installFakeReadUrl();
  process.env.PATH = binDir;
  req.resetToolRequirementCache();
  assert.match(readingUrlsRule(), /call `readUrl`/);
});

test("GET /api/health/tools is admin-only and reports hidden tools without values", async () => {
  const db = getDb();
  db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)").run(1, "admin@example.com", "admin", "admin", "admin", "[]");
  db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)").run(2, "member@example.com", "member", "member", "chat", "[]");
  const adminKey = generateApiKey(1, "test admin").rawKey;
  const memberKey = generateApiKey(2, "test member").rawKey;
  // No-session 401 comes from requireAdminResponse (covered in admin-guards.test.ts); without a bearer, getApiSession reads Next cookies.
  const call = (key: string) => healthToolsRoute.GET(new Request("http://localhost/api/health/tools", { headers: { authorization: `Bearer ${key}` } }));

  assert.equal((await call(memberKey)).status, 403);

  process.env.EXAMPLE_TEST_API_KEY = SECRET_VALUE;
  const res = await call(adminKey);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes(SECRET_VALUE));
  const body = JSON.parse(text);
  assert.equal(body.ok, false);
  assert.ok(body.hiddenTools.includes("readUrl"));
  assert.ok(!body.hiddenTools.includes("exampleSearch"));
  const readUrl = body.requirements.find((r: { id: string }) => r.id === "read-url");
  assert.deepEqual(readUrl.missing, ["read-url (not on PATH)"]);
});
