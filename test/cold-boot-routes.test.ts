import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import type * as DbModule from "../lib/db";
import type * as WorkspacesModule from "../lib/workspaces";

const dir = mkdtempSync(join(tmpdir(), "cold-routes-"));
process.env.DATA_DIR = dir;
register("../scripts/test-ts-loader.mjs", import.meta.url);
const dbModule: typeof DbModule = await import("../lib/db" + ".ts");
const workspaces: typeof WorkspacesModule = await import("../lib/workspaces" + ".ts");
const json = await import("../lib/json-response" + ".ts");
after(() => { dbModule.closeDb(); rmSync(dir, { recursive: true, force: true }); });

function route(file: string, imports: Record<string, unknown>): { GET: (request: Request) => Promise<Response> } {
  const exports = {};
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(code, { exports, require: (name: string) => {
    assert.ok(name in imports, `unexpected import ${name}`);
    return imports[name];
  }, Response, Request, URL, Date, Map, console });
  return exports as { GET: (request: Request) => Promise<Response> };
}

test("workspace list batches counts for rows and sources, skips probes by default, and compresses", async (t) => {
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const rootPath = join(dir, `workspace-${i}`);
    mkdirSync(rootPath);
    ids.push(workspaces.createLinkedWorkspace({ name: `Workspace ${i} ${"x".repeat(3000)}`, rootPath }).id);
  }
  const db = dbModule.getDb();
  const insert = db.prepare("INSERT INTO threads(id, workspace_id, updated_at) VALUES (?, ?, ?)");
  insert.run("a", ids[0], new Date().toISOString());
  insert.run("b", ids[0], new Date().toISOString());
  insert.run("old", ids[1], new Date(Date.now() - 3 * 3600000).toISOString());
  let probes = 0;
  const api = route("app/api/workspaces/route.ts", {
    "@/lib/api-auth": { getApiSession: async () => ({ role: "admin", userId: 1 }) },
    "@/lib/db": dbModule,
    "@/lib/json-response": json,
    "@/lib/project-folders": { projectFoldersOf: () => [] },
    "@/lib/sessions/herdr.js": { isRemoteServer: () => false },
    "@/lib/sessions/workspace-settings": {},
    "@/lib/workspace-files-runas": { workspaceRunAs: () => null },
    "@/lib/workspace-locality": { workspaceLocalDiskBlock: () => null },
    "@/lib/workspaces": { ...workspaces, probeWorkspaceWritable: () => { probes++; return true; } },
  });
  const queries: string[] = [];
  const prepare = db.prepare;
  t.mock.method(db, "prepare", function (sql: string) { queries.push(sql); return prepare.call(db, sql); });
  const response = await api.GET(new Request("http://example.test/api/workspaces"));
  assert.equal(response.headers.get("vary"), "Accept-Encoding");
  const body = await response.json();
  assert.equal(probes, 0);
  assert.equal(body.workspaces.find((w: { id: string }) => w.id === ids[0]).activeThreadCount, 2);
  assert.equal(body.workspaces.find((w: { id: string }) => w.id === ids[1]).activeThreadCount, 0);
  assert.equal(body.sources.find((s: { workspace_id: string }) => s.workspace_id === ids[0]).activeThreadCount, 2);
  assert.ok(body.workspaces.every((w: { writable: unknown }) => w.writable === null));
  assert.equal(queries.filter((sql) => /COUNT\(\*\) AS count FROM threads/.test(sql)).length, 1);
  assert.match(queries.find((sql) => /COUNT\(\*\) AS count FROM threads/.test(sql))!, /GROUP BY workspace_id/);
  const probed = await api.GET(new Request("http://example.test/api/workspaces?probe=1"));
  assert.equal(probes, 3);
  assert.ok((await probed.json()).workspaces.every((w: { writable: boolean }) => w.writable));
  const compressed = await api.GET(new Request("http://example.test/api/workspaces", { headers: { "accept-encoding": "gzip" } }));
  assert.equal(compressed.headers.get("content-encoding"), "gzip");
});

test("catalog cwds=0 skips live catalog discovery and retains harness/server metadata", async () => {
  let catalogs = 0;
  let watcher = 0;
  let isAdmin = true;
  const harnesses = [{ id: "example", label: "Example", kind: "cli", models: [{ id: "default", label: "Default" }] }];
  const api = route("app/api/sessions/catalog/route.ts", {
    "@/lib/sessions/guard": { requireSessionsUser: async () => ({ isAdmin }), canUseSessions: () => true, sessionErrorResponse: () => new Response(null, { status: 500 }) },
    "@/lib/sessions/herdr.js": { harnessCatalog: () => harnesses, runAsServerKeys: () => ["remote"] },
    "@/lib/sessions/service": { sessionCatalog: async () => { catalogs++; return { harnesses, cwds: ["/tmp/live"] }; } },
    "@/lib/sessions/watcher": { ensureSessionWatcher: () => { watcher++; } },
    "@/lib/workspaces": { listWorkspaces: () => [{ status: "ready" }] },
  });
  const fast = await api.GET(new Request("http://example.test/api/sessions/catalog?cwds=0"));
  assert.deepEqual(await fast.json(), { harnesses, cwds: [], runAsServers: ["remote"] });
  assert.equal(catalogs, 0);
  const normal = await api.GET(new Request("http://example.test/api/sessions/catalog"));
  assert.deepEqual((await normal.json()).cwds, ["/tmp/live"]);
  assert.equal(catalogs, 1);
  isAdmin = false;
  const member = await api.GET(new Request("http://example.test/api/sessions/catalog?cwds=0"));
  const body = await member.json();
  assert.deepEqual(body.cwds, []);
  assert.equal(body.runAsServers, undefined);
  assert.equal(catalogs, 1);
  assert.equal(watcher, 3);
});
