// Auth guards and param parsing shared by the /api/jobs routes (lib/jobs/http.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as HttpModule from "../lib/jobs/http";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as AuthModule from "../lib/auth";
import type * as DbModule from "../lib/db";
import type * as StoreModule from "../lib/jobs/store";

const dataDir = mkdtempSync(join(tmpdir(), "jobs-http-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-jobs-http-0123456789";
process.env.STRANGER_AGENTS_FEATURES = "jobs";
delete process.env.STRANGER_AGENTS_ADMIN_EMAILS;
register("../scripts/test-ts-loader.mjs", import.meta.url);
// lib/auth.ts imports the extensionless `next/headers`, which Node's ESM resolver can't find on its own.
register(
  "data:text/javascript," +
    encodeURIComponent(
      'export const resolve = (s, c, next) => next(s === "next/headers" ? "next/headers.js" : s, c);',
    ),
);

// Bundled plugins load through require(), which the test loader doesn't provide; their load errors are noise here.
const quiet = console.error;
console.error = () => {};
const http: typeof HttpModule = await import("../lib/jobs/http" + ".ts");
const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { createSessionToken }: typeof AuthModule = await import("../lib/auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { insertRun }: typeof StoreModule = await import("../lib/jobs/store" + ".ts");
console.error = quiet;

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
const addUser = (id: number, email: string, role: string) =>
  db.prepare("INSERT INTO users (id, email, name, role, tool_profile, capabilities) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, email, email.split("@")[0], role, "chat", '["publish"]');
addUser(1, "admin@example.com", "admin");
addUser(2, "botley@example.com", "member");
addUser(3, "acme@example.com", "member");

const adminWorkerKey = generateApiKey(1, "worker", ["jobs:worker"]).rawKey;
const memberWorkerKey = generateApiKey(2, "worker", ["jobs:worker"]).rawKey;
const adminUnscopedKey = generateApiKey(1, "cli").rawKey;
const adminJobsKey = generateApiKey(1, "jobs", ["jobs"]).rawKey;
const memberUnscopedKey = generateApiKey(2, "cli").rawKey;
const memberJobsKey = generateApiKey(2, "jobs", ["jobs"]).rawKey;
const memberAdoptKey = generateApiKey(2, "adopt", ["sessions:adopt"]).rawKey;
const adminJwt = await createSessionToken(1, "admin@example.com", "admin", "chat", []);

const bearer = (token: string) =>
  new Request("http://example.com/api/jobs/claim", { headers: { Authorization: `Bearer ${token}` } });
const body = async (res: unknown) => {
  assert.ok(res instanceof Response, `expected a Response, got ${JSON.stringify(res)}`);
  return { status: res.status, json: await res.json() };
};

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (v: Record<string, string | undefined>) => {
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    }
  };
  apply(vars);
  return fn().finally(() => apply(prev));
}

// ─── requireWorker ───

test("requireWorker returns the workerId for an admin key scoped jobs:worker", async () => {
  assert.equal(await http.requireWorker(bearer(adminWorkerKey), "runner-1.acme_A"), "runner-1.acme_A");
});

test("requireWorker 404s when the jobs flag is off, before any auth", async () => {
  await withEnv({ STRANGER_AGENTS_FEATURES: "-jobs" }, async () => {
    const res = await body(await http.requireWorker(bearer(adminWorkerKey), "runner-1"));
    assert.equal(res.status, 404);
    assert.match(res.json.error, /background jobs are off/);
  });
});

test("requireWorker rejects unscoped keys, jobs-scoped keys, other-scope keys and JWT bearers", async () => {
  for (const token of [adminUnscopedKey, adminJobsKey, memberAdoptKey, adminJwt]) {
    assert.deepEqual(await body(await http.requireWorker(bearer(token), "runner-1")), {
      status: 401,
      json: { error: "worker API key with scope jobs:worker required" },
    });
  }
});

test("requireWorker rejects unknown keys and requests with no Authorization header", async () => {
  assert.equal((await body(await http.requireWorker(bearer("fg_not-a-real-key"), "runner-1"))).status, 401);
  assert.equal((await body(await http.requireWorker(bearer("garbage"), "runner-1"))).status, 401);
  // No header: requireScope short-circuits before the cookie lookup.
  const bare = new Request("http://example.com/api/jobs/claim");
  assert.equal((await body(await http.requireWorker(bare, "runner-1"))).status, 401);
});

test("requireWorker 403s a jobs:worker key that belongs to a member", async () => {
  assert.deepEqual(await body(await http.requireWorker(bearer(memberWorkerKey), "runner-1")), {
    status: 403,
    json: { error: "worker keys must belong to an admin" },
  });
});

test("requireWorker re-reads the key owner's role, so a demoted admin's worker key stops working", async () => {
  const key = generateApiKey(3, "worker", ["jobs:worker"]).rawKey;
  db.prepare("UPDATE users SET role = 'admin' WHERE id = 3").run();
  assert.equal(await http.requireWorker(bearer(key), "runner-1"), "runner-1");
  db.prepare("UPDATE users SET role = 'member' WHERE id = 3").run();
  assert.equal((await body(await http.requireWorker(bearer(key), "runner-1"))).status, 403);
});

test("requireWorker validates workerId: 1-64 chars of [A-Za-z0-9._-], strings only", async () => {
  assert.equal(await http.requireWorker(bearer(adminWorkerKey), "a"), "a");
  assert.equal(await http.requireWorker(bearer(adminWorkerKey), "w".repeat(64)), "w".repeat(64));
  const bad: unknown[] = ["", "w".repeat(65), "runner 1", "runner/1", "../etc", "runner\n1", "rünner", 42, null, undefined, ["runner"]];
  for (const workerId of bad) {
    const res = await body(await http.requireWorker(bearer(adminWorkerKey), workerId));
    assert.equal(res.status, 400, `workerId ${JSON.stringify(workerId)} should be rejected`);
    assert.match(res.json.error, /workerId must match/);
  }
});

test("requireWorker checks auth before workerId, so a bad key with a bad id is a 401", async () => {
  assert.equal((await body(await http.requireWorker(bearer(memberUnscopedKey), "bad id"))).status, 401);
  assert.equal((await body(await http.requireWorker(bearer(memberWorkerKey), "bad id"))).status, 403);
});

// ─── requireJobsUser ───

test("requireJobsUser accepts unscoped keys, jobs-scoped keys and JWT bearers with fresh DB claims", async () => {
  const user = await http.requireJobsUser(bearer(memberJobsKey));
  assert.deepEqual(user, { userId: 2, email: "botley@example.com", role: "member", toolProfile: "chat", capabilities: ["publish"] });
  assert.equal(((await http.requireJobsUser(bearer(memberUnscopedKey))) as { userId: number }).userId, 2);
  // The JWT claims an empty capability list; the DB row wins.
  const fromJwt = await http.requireJobsUser(bearer(adminJwt));
  assert.deepEqual(fromJwt, { userId: 1, email: "admin@example.com", role: "admin", toolProfile: "chat", capabilities: ["publish"] });
});

test("requireJobsUser rejects keys scoped to something other than jobs", async () => {
  for (const token of [memberWorkerKey, memberAdoptKey, "fg_unknown"]) {
    assert.deepEqual(await body(await http.requireJobsUser(bearer(token))), { status: 401, json: { error: "Not authenticated" } });
  }
});

test("requireJobsUser 401s a valid JWT whose user row was deleted", async () => {
  addUser(9, "gone@example.com", "member");
  const jwt = await createSessionToken(9, "gone@example.com", "member", "chat", []);
  db.prepare("DELETE FROM users WHERE id = 9").run();
  assert.equal((await body(await http.requireJobsUser(bearer(jwt)))).status, 401);
});

test("requireJobsUser 404s when the jobs flag is off", async () => {
  await withEnv({ STRANGER_AGENTS_FEATURES: "-jobs" }, async () => {
    assert.equal((await body(await http.requireJobsUser(bearer(adminUnscopedKey)))).status, 404);
  });
});

// ─── loadRunParam ───

const runId = insertRun(db, { jobType: "test:noop", input: {}, executor: "exec", requestedBy: 2 });

test("loadRunParam returns the run for a canonical numeric id", async () => {
  const run = await http.loadRunParam(Promise.resolve({ id: String(runId) }));
  assert.ok(!(run instanceof Response));
  assert.equal(run.id, runId);
  assert.equal(run.requested_by, 2);
});

test("loadRunParam 400s non-canonical ids instead of parsing a prefix", async () => {
  for (const id of ["", "abc", `${runId}abc`, `0${runId}`, ` ${runId}`, `${runId}.0`, "1e3", "+1", "99999999999999999999"]) {
    assert.deepEqual(await body(await http.loadRunParam(Promise.resolve({ id }))), {
      status: 400,
      json: { error: "invalid job id" },
    }, `id ${JSON.stringify(id)}`);
  }
});

test("loadRunParam 404s a well-formed id with no run", async () => {
  assert.deepEqual(await body(await http.loadRunParam(Promise.resolve({ id: String(runId + 1000) }))), {
    status: 404,
    json: { error: "job not found" },
  });
});

// ─── threadReadable ───

test("threadReadable allows the owner, admins, and anyone on a shared thread", () => {
  const owner = { userId: 2, email: "botley@example.com", role: "member", toolProfile: "chat", capabilities: [] };
  const other = { ...owner, userId: 3, email: "acme@example.com" };
  const admin = { ...owner, userId: 1, email: "admin@example.com", role: "admin" };
  const thread = createThread({ userId: 2, title: "botley jobs" });
  assert.equal(http.threadReadable(owner, thread.id), null);
  assert.equal(http.threadReadable(admin, thread.id), null);
  const denied = http.threadReadable(other, thread.id);
  assert.equal(denied?.status, 403);
  db.prepare("UPDATE threads SET shared = 1 WHERE id = ?").run(thread.id);
  assert.equal(http.threadReadable(other, thread.id), null);
});

test("threadReadable 404s a missing thread, even for admins", async () => {
  const admin = { userId: 1, email: "admin@example.com", role: "admin", toolProfile: "chat", capabilities: [] };
  assert.deepEqual(await body(http.threadReadable(admin, "no-such-thread")), { status: 404, json: { error: "Not found" } });
});

// ─── readJson ───

test("readJson parses a JSON body and 400s malformed or empty bodies", async () => {
  const post = (b: string) => new Request("http://example.com/api/jobs", { method: "POST", body: b });
  assert.deepEqual(await http.readJson(post('{"workerId":"runner-1"}')), { workerId: "runner-1" });
  for (const b of ["{not json", ""]) {
    assert.deepEqual(await body(await http.readJson(post(b))), { status: 400, json: { error: "invalid JSON body" } });
  }
});
