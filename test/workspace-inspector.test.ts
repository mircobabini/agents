import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import { workspaceInspectorTabs } from "../lib/workspace-inspector.ts";

const tmp = mkdtempSync(join(tmpdir(), "workspace-inspector-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-workspace-inspector-0123456789";
(process.env as Record<string, string>).NODE_ENV = "test";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const workspacesRoute = await import("../app/api/workspaces/route" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const root = join(tmp, "ws");
mkdirSync(root, { recursive: true });
const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (1, 'admin@example.com', 'Admin', 'admin', 'team')").run();
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, meta, created_by) VALUES ('ws-default', 'Default', 'linked', ?, 'ready', '{}', 1)").run(root);
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, meta, created_by) VALUES ('ws-custom', 'Custom', 'linked', ?, 'ready', ?, 1)").run(root, JSON.stringify({ projectFolders: ["apps", "content"] }));
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, meta, created_by) VALUES ('ws-empty', 'Empty', 'linked', ?, 'ready', ?, 1)").run(root, JSON.stringify({ projectFolders: [] }));
const adminKey = generateApiKey(1, "cli").rawKey;

test("workspaceInspectorTabs hides manifest on linked workspaces and drops terminal", () => {
  assert.deepEqual(workspaceInspectorTabs("linked"), ["settings", "files"]);
  assert.deepEqual(workspaceInspectorTabs("managed"), ["settings", "manifest", "files"]);
});

test("GET /api/workspaces includes projectFolders on every workspace", async () => {
  const res = await workspacesRoute.GET(new Request("http://x/api/workspaces", {
    headers: { authorization: `Bearer ${adminKey}` },
  }));
  assert.equal(res.status, 200);
  const body = await res.json() as { workspaces: Array<{ id: string; projectFolders?: string[] }> };
  const byId = new Map(body.workspaces.map((w) => [w.id, w.projectFolders]));
  assert.deepEqual(byId.get("ws-default"), ["projects"]);
  assert.deepEqual(byId.get("ws-custom"), ["apps", "content"]);
  assert.deepEqual(byId.get("ws-empty"), []);
});
