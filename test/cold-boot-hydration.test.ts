import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = readFileSync("components/brew-chat-workspace.tsx", "utf8");
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function evaluate(code: string, context: Record<string, unknown>) {
  return runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
}

function hydration() {
  const auth = deferred<Response>();
  const threads = deferred<Response>();
  const calls: string[] = [];
  const warnings: unknown[] = [];
  let loaded = false;
  let hydrated = false;
  let restored: Array<{ id: string }> = [];
  let storageReads = 0;
  const start = source.indexOf('    // Start the DB request');
  const end = source.indexOf('    // Load modes', start);
  evaluate(source.slice(start, end), {
    fetch: (url: string) => { calls.push(url); return url === "/api/threads" ? threads.promise : auth.promise; },
    setCurrentUser() {}, setStorageUser() {},
    setHydrated: (value: boolean) => { hydrated = value; },
    setInitialThreadsLoaded: (value: boolean) => { loaded = value; },
    consumeRecoveryFlag: () => false,
    loadThreads: () => { storageReads++; return []; },
    window: { location: { hash: "" } },
    setThreads: (value: Array<{ id: string }>) => { restored = value; },
    setActiveThreadId() {}, setSelectedModel() {},
    dbSyncedThreadsRef: { current: new Set() },
    userGet: () => true,
    console: { warn: (...args: unknown[]) => warnings.push(args) },
  });
  return { auth, threads, calls, warnings, get loaded() { return loaded; }, get hydrated() { return hydrated; }, get restored() { return restored; }, get storageReads() { return storageReads; } };
}

test("mount starts auth and threads together, then restores DB threads after auth", async () => {
  const h = hydration();
  assert.deepEqual(h.calls, ["/api/threads", "/api/auth/me"]);
  const rows = Array.from({ length: 21 }, (_, i) => ({ id: `thread-${i}`, updated_at: new Date().toISOString() }));
  h.threads.resolve(Response.json(rows));
  await flush();
  assert.equal(h.storageReads, 0);
  assert.equal(h.loaded, false);
  h.auth.resolve(Response.json({ email: "member@example.test" }));
  await flush();
  assert.equal(h.loaded, true);
  assert.equal(h.hydrated, true);
  assert.equal(h.restored.length, 21);
  assert.equal(h.warnings.length, 0);
});

test("logged-out and failed thread requests settle without creating chats or error flashes", async () => {
  const loggedOut = hydration();
  loggedOut.auth.resolve(new Response(null, { status: 401 }));
  loggedOut.threads.resolve(new Response(null, { status: 401 }));
  await flush();
  assert.equal(loggedOut.storageReads, 0);
  assert.equal(loggedOut.loaded, true);
  assert.equal(loggedOut.hydrated, true);
  assert.equal(loggedOut.warnings.length, 0);
  assert.equal(loggedOut.calls.length, 2);
  const failed = hydration();
  failed.auth.resolve(Response.json({ email: "member@example.test" }));
  failed.threads.reject(new Error("offline"));
  await flush();
  assert.equal(failed.loaded, true);
  assert.equal(failed.warnings.length, 0);
  assert.equal(failed.calls.length, 2);
});

test("21 early adopt requests wait for hydration and reuse the loaded thread rows", async () => {
  const ready = deferred<void>();
  const threadsRef = { current: [] as Array<{ id: string }> };
  const start = source.indexOf("  const adoptThread = useCallback(");
  const end = source.indexOf("  // Retire pending starts", start);
  const context = {
    initialThreadsReady: ready,
    threadsRef,
    adoptingRef: { current: new Map() },
    adoptFailedRef: { current: new Set() },
    useCallback: (fn: unknown) => fn,
    fetch: () => assert.fail("hydrated threads should not be fetched again"),
    adopt: null as null | ((id: string) => Promise<boolean>),
    Promise,
  };
  evaluate(`${source.slice(start, end)}\nadopt = adoptThread;`, context);
  const jobs = Array.from({ length: 21 }, (_, i) => context.adopt!(`thread-${i}`));
  assert.equal(context.adopt!("thread-0"), jobs[0]);
  await flush();
  assert.equal(context.adoptingRef.current.size, 21);
  threadsRef.current = Array.from({ length: 21 }, (_, i) => ({ id: `thread-${i}` }));
  ready.resolve();
  assert.ok((await Promise.all(jobs)).every(Boolean));
  assert.equal(context.adoptingRef.current.size, 0);
});

test("one mount context refresh still populates agents and the default agent", async () => {
  assert.equal((source.match(/fetch\("\/api\/context"\)/g) ?? []).length, 1);
  const start = source.indexOf("  const refreshActiveAgent = useCallback(");
  const end = source.indexOf("  const selectAgentFolder", start);
  assert.ok(end > start);
  const folders = [{ id: "example", name: "Example", selected: true }];
  let agents: unknown[] = [];
  let selected: unknown;
  const context = {
    useCallback: (fn: unknown) => fn,
    fetch: async () => Response.json({ folders: { agents: folders } }),
    setAgents: (values: unknown[]) => { agents = values; },
    setDefaultAgent: (value: unknown) => { selected = value; },
    refresh: null as null | (() => Promise<unknown>),
  };
  evaluate(`${source.slice(start, end)}\nrefresh = refreshActiveAgent;`, context);
  await context.refresh!();
  assert.equal((agents[0] as { id: string }).id, "example");
  assert.equal((selected as { id: string }).id, "example");
  assert.match(source, /if \(centerView !== "chat"\) return;\s*void refreshActiveAgent\(\)/);
});
