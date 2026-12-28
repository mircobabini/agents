// Agent folder and file routes under /api/context/:section/folders: auth, ownership, and what each role may change.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as AuthModule from "../lib/auth";
import type * as ContextModule from "../lib/context";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "context-folder-routes-"));
process.env.DATA_DIR = dataDir;
process.env.GOOGLE_ALLOWED_DOMAINS = "acme.com";
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-context-folder-routes-0123";
register("../scripts/test-ts-loader.mjs", import.meta.url);
// The folder route reads the session cookie via next/headers; serve it from a per-test jar instead of a live request.
register(
  "data:text/javascript," +
    encodeURIComponent(
      'export const resolve = (s, c, next) => s === "next/headers" ? { shortCircuit: true, url: "data:text/javascript,' +
        encodeURIComponent(
          "export const cookies = async () => ({ get: (n) => { const v = globalThis.__cookieJar?.[n]; return v === undefined ? undefined : { name: n, value: v }; } });",
        ) +
        '" } : next(s, c);',
    ),
);

const { createSessionToken }: typeof AuthModule = await import("../lib/auth" + ".ts");
const { SESSION_COOKIE } = await import("../lib/session-cookie" + ".ts");
const ctx: typeof ContextModule = await import("../lib/context" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const folderRoute = await import("../app/api/context/[sectionId]/folders/[folderId]/route" + ".ts");
const fileRoute = await import("../app/api/context/[sectionId]/folders/[folderId]/[fileId]/route" + ".ts");
after(() => rmSync(dataDir, { recursive: true, force: true }));

const users = {
  admin: [1, "admin@acme.com", "admin"],
  pat: [2, "pat@acme.com", "member"],
  sam: [3, "sam@acme.com", "member"],
  guest: [4, "guest@example.com", "member"],
} as const;
type Who = keyof typeof users | null;
const db = getDb();
for (const [id, email, role] of Object.values(users)) {
  db.prepare("INSERT INTO users (id, email, name, role, tool_profile, invited) VALUES (?, ?, ?, ?, 'team', ?)")
    .run(id, email, email.split("@")[0], role, email.endsWith("@example.com") ? 1 : 0);
}
const jwt = Object.fromEntries(
  await Promise.all(Object.entries(users).map(async ([k, [id, email, role]]) => [k, await createSessionToken(id, email, role, "team", [])])),
) as Record<keyof typeof users, string>;

type Handler = (r: Request, p: unknown) => Promise<Response>;
const send = async (handler: Handler, who: Who, url: string, method: string, params: Record<string, string>, body?: unknown) => {
  (globalThis as { __cookieJar?: Record<string, string> }).__cookieJar = who ? { [SESSION_COOKIE]: jwt[who] } : {};
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (who) headers.authorization = `Bearer ${jwt[who]}`;
  const res = await handler(
    new Request(`http://x${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    { params: Promise.resolve(params) },
  );
  return { status: res.status, json: await res.json() };
};
const folder = (method: "PATCH" | "POST" | "DELETE", who: Who, folderId: string, body?: unknown) =>
  send((folderRoute as Record<string, Handler>)[method], who, `/api/context/agents/folders/${folderId}`, method, { sectionId: "agents", folderId }, body);
const file = (method: "GET" | "PUT" | "PATCH" | "DELETE", who: Who, folderId: string, fileId: string, body?: unknown) =>
  send((fileRoute as Record<string, Handler>)[method], who, `/api/context/agents/folders/${folderId}/${fileId}`, method, { sectionId: "agents", folderId, fileId }, body);

const agentsDir = join(dataDir, "context", "agents");
const seed = (id: string, meta?: Partial<ContextModule.FolderMeta>) => {
  ctx.saveFolderFile("agents", id, "identity", id, `# ${id}\n\n${id.toUpperCase()} identity\n`, { emoji: "🦊" });
  ctx.saveFolderFile("agents", id, "soul", `${id} soul`, `${id} soul\n`);
  if (meta) ctx.writeFolderMeta("agents", id, meta);
};
seed("helper");
seed("pats-agent", { scope: "user", ownerId: 2, sharedWith: [3] });
seed("sams-agent", { scope: "user", ownerId: 3 });
const selectedFor = (uid: number) => ctx.getFolders("agents", uid).filter((f) => f.selected).map((f) => f.id);

// ─── PATCH /folders/:id ───

test("PATCH folder: signed-out is 401, unsafe ids and other people's personal agents are 404", async () => {
  assert.equal((await folder("PATCH", null, "helper", { selected: true })).status, 401);
  assert.equal((await folder("PATCH", "pat", "..", { selected: true })).status, 404);
  const hidden = await folder("PATCH", "pat", "sams-agent", { selected: true });
  assert.equal(hidden.status, 404);
  assert.deepEqual(selectedFor(2), [], "nothing was selected");
});

test("PATCH folder: selecting returns the folder and is per person", async () => {
  const res = await folder("PATCH", "pat", "pats-agent", { selected: true });
  assert.equal(res.status, 200);
  assert.equal(res.json.id, "pats-agent");
  assert.equal(res.json.selected, true);
  assert.equal((await folder("PATCH", "sam", "pats-agent", { selected: true })).status, 200, "a share-list member can pick it");
  assert.equal((await folder("PATCH", "guest", "helper", { selected: true })).status, 200, "invitees can pick shared agents");
  assert.deepEqual(selectedFor(2), ["pats-agent"]);
  assert.deepEqual(selectedFor(4), ["helper"]);
  assert.equal((await folder("PATCH", "pat", "helper", {})).status, 400);
});

test("PATCH folder meta is admin-only, even for the agent's owner", async () => {
  const res = await folder("PATCH", "pat", "pats-agent", { meta: { scope: "shared" } });
  assert.equal(res.status, 403);
  assert.deepEqual(ctx.readFolderMeta("agents", "pats-agent"), { scope: "user", ownerId: 2, sharedWith: [3] });
});

test("PATCH folder meta (admin): share list keeps only real user ids and bad fields are ignored", async () => {
  const res = await folder("PATCH", "admin", "pats-agent", { meta: { scope: "public", ownerId: "3", sharedWith: [4, 4, 999, "3", 1.5] } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.meta, { scope: "user", ownerId: 2, sharedWith: [4] });
  assert.deepEqual(ctx.readFolderMeta("agents", "pats-agent"), { scope: "user", ownerId: 2, sharedWith: [4] });
  assert.equal(ctx.folderAccess("agents", "pats-agent", { userId: 3, role: "member" }), "none", "sam lost access");

  const shared = await folder("PATCH", "admin", "pats-agent", { meta: { scope: "shared" } });
  assert.deepEqual(shared.json.meta, { scope: "shared", ownerId: null, sharedWith: [] });
  await folder("PATCH", "admin", "pats-agent", { meta: { scope: "user", ownerId: 2, sharedWith: [3] } });
  assert.deepEqual(ctx.readFolderMeta("agents", "pats-agent"), { scope: "user", ownerId: 2, sharedWith: [3] });
});

// ─── POST /folders/:id ───

test("POST folder: only admins create agents; members, invitees and bad ids create nothing", async () => {
  assert.equal((await folder("POST", null, "newbie", {})).status, 401);
  assert.equal((await folder("POST", "admin", "..", {})).status, 400);
  assert.equal((await folder("POST", "admin", ".hidden", {})).status, 400);
  const guest = await folder("POST", "guest", "newbie", {});
  assert.deepEqual([guest.status, guest.json.error], [403, "Forbidden"]);
  const member = await folder("POST", "pat", "newbie", {});
  assert.deepEqual([member.status, member.json.error], [403, "Only admins can create agents"]);
  assert.equal(existsSync(join(agentsDir, "newbie")), false);
  assert.ok(!readdirSync(join(dataDir, "context")).includes(".hidden"));
});

test("POST folder (admin): new agent is personal to its creator and skips unsafe initial file ids", async () => {
  const res = await folder("POST", "admin", "newbie", {
    files: [
      { id: "identity", name: "Newbie", content: "# Newbie\n" },
      { id: "../../escape", name: "x", content: "x" },
      { id: 42, name: "x", content: "x" },
      null,
    ],
  });
  assert.deepEqual([res.status, res.json], [201, { ok: true, folderId: "newbie" }]);
  assert.deepEqual(readdirSync(join(agentsDir, "newbie")).sort(), ["identity.md", "meta.json"]);
  assert.equal(existsSync(join(dataDir, "escape.md")), false);
  assert.equal(existsSync(join(dataDir, "context", "escape.md")), false);
  assert.deepEqual(ctx.readFolderMeta("agents", "newbie"), { scope: "user", ownerId: 1, sharedWith: [] });
  assert.equal((await folder("POST", "admin", "newbie", {})).status, 409);
  assert.equal((await folder("POST", "admin", "helper", {})).status, 409, "can't re-create an existing agent");
});

// ─── DELETE /folders/:id ───

test("DELETE folder: hidden agents 404, read-only callers 403, and neither removes anything", async () => {
  assert.equal((await folder("DELETE", null, "helper")).status, 401);
  assert.equal((await folder("DELETE", "pat", "..")).status, 404);
  assert.equal((await folder("DELETE", "pat", "sams-agent")).status, 404);
  assert.equal((await folder("DELETE", "sam", "pats-agent")).status, 403, "shared-with is read-only");
  assert.equal((await folder("DELETE", "guest", "helper")).status, 403, "invitees can't delete shared agents");
  for (const id of ["helper", "pats-agent", "sams-agent"]) assert.ok(existsSync(join(agentsDir, id)), id);
});

test("DELETE folder: the owner removes their agent; a second delete is 404", async () => {
  seed("doomed", { scope: "user", ownerId: 2 });
  assert.deepEqual(await folder("DELETE", "pat", "doomed"), { status: 200, json: { ok: true } });
  assert.equal(existsSync(join(agentsDir, "doomed")), false);
  assert.equal((await folder("DELETE", "pat", "doomed")).status, 404);
});

// ─── /folders/:id/:fileId ───

test("file GET: other people's personal agents and unsafe ids are 404, never 403", async () => {
  assert.equal((await file("GET", null, "helper", "identity")).status, 401);
  assert.equal((await file("GET", "pat", "sams-agent", "identity")).status, 404);
  assert.equal((await file("GET", "pat", "helper", "..")).status, 404);
  assert.equal((await file("GET", "pat", "helper", "notes")).status, 404, "only identity/soul auto-create");
  const shared = await file("GET", "sam", "pats-agent", "soul");
  assert.deepEqual([shared.status, shared.json.content], [200, "pats-agent soul\n"]);
});

test("file writes: share-list members and invitees are read-only", async () => {
  assert.equal((await file("PUT", "sam", "pats-agent", "identity", { name: "Hijack", content: "x" })).status, 403);
  assert.equal((await file("PATCH", "sam", "pats-agent", "identity", { content: "x" })).status, 403);
  assert.equal((await file("PUT", "guest", "helper", "identity", { name: "Hijack", content: "x" })).status, 403);
  assert.equal((await file("PUT", "pat", "sams-agent", "identity", { name: "Hijack", content: "x" })).status, 404);
  assert.match(readFileSync(join(agentsDir, "pats-agent", "identity.md"), "utf-8"), /PATS-AGENT identity/);
  assert.match(readFileSync(join(agentsDir, "helper", "identity.md"), "utf-8"), /HELPER identity/);
});

test("file PUT requires name and content and keeps the existing emoji when the body omits it", async () => {
  assert.equal((await file("PUT", "pat", "pats-agent", "identity", { name: "Pat" })).status, 400);
  assert.equal((await file("PUT", "pat", "pats-agent", "identity", { content: "x" })).status, 400);
  const res = await file("PUT", "pat", "pats-agent", "identity", { name: "Pat's agent", content: "# Pat v2\n" });
  assert.equal(res.status, 200);
  assert.equal(ctx.getFolderFile("agents", "pats-agent", "identity")!.emoji, "🦊");
  assert.equal(ctx.getFolderFile("agents", "pats-agent", "identity")!.content, "# Pat v2\n");
});

test("file PATCH updates only the fields sent", async () => {
  const res = await file("PATCH", "pat", "pats-agent", "soul", { content: "new soul\n" });
  assert.equal(res.status, 200);
  const soul = ctx.getFolderFile("agents", "pats-agent", "soul")!;
  assert.deepEqual([soul.name, soul.content], ["pats-agent soul", "new soul\n"]);
  assert.equal((await file("PATCH", "pat", "pats-agent", "notes", { content: "x" })).status, 404);
  assert.equal(existsSync(join(agentsDir, "pats-agent", "notes.md")), false);
});

test("file DELETE is refused for agent files, even for admins", async () => {
  const res = await file("DELETE", "admin", "helper", "soul");
  assert.equal(res.status, 403);
  assert.ok(existsSync(join(agentsDir, "helper", "soul.md")));
  assert.equal((await file("DELETE", "pat", "sams-agent", "soul")).status, 404);
});
