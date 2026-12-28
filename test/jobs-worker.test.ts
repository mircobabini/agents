// End-to-end: the real worker loop against a stub /api/jobs server backed by the real store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { appendProgress, cancelRun, claimRuns, completeRun, ensureJobsSchema, getRun, heartbeatRun, insertRun, parseJson } from "../lib/jobs/store.ts";
import { normalizeJobType } from "../lib/jobs/define.ts";
import { execEchoJobType } from "../lib/jobs/builtin.ts";
import { loadConfig } from "../worker/lib/config.mjs";
import { Worker } from "../worker/lib/worker.mjs";
import { LineTail, parseClaudeOutput, ProgressQueue, PROGRESS_LINE_MAX, PROGRESS_PENDING_MAX, workspaceStateKey } from "../worker/lib/run-job.mjs";

// These tests run jail:true claims with JAIL_RUN=passthrough, which the worker refuses without this.
process.env.WORKER_ALLOW_UNJAILED = "1";

const KEY = "fg_test_worker";
const echoType = normalizeJobType(execEchoJobType);

type Harness = {
  db: Database.Database;
  url: string;
  dir: string;
  overrides: Map<number, Record<string, unknown>>;
  close(): Promise<void>;
};

async function harness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "jobs-worker-"));
  const db = new Database(join(dir, "agents.db"));
  ensureJobsSchema(db);
  const overrides = new Map<number, Record<string, unknown>>();
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: "no" });
    const m = req.url!.match(/^\/api\/jobs\/(?:(\d+)\/)?(claim|heartbeat|progress|complete)$/);
    if (!m) return send(404, { error: "route" });
    const [, idStr, action] = m;
    const id = Number(idStr);
    if (action === "claim") {
      const runs = claimRuns(db, { runnerId: body.workerId, capabilities: body.capabilities, max: body.max, leaseMs: 60_000 });
      return send(200, {
        jobs: runs.map((run) => {
          const input = run.executor === "exec" ? echoType.input.parse(parseJson(run.input, {})) : parseJson(run.input, {});
          return {
            id: run.id,
            type: run.job_type,
            executor: run.executor,
            attempt: run.attempt,
            input,
            prompt: run.executor === "claude" ? "write a file" : null,
            command: run.executor === "exec" ? echoType.command!(input as never, {} as never) : null,
            model: "claude-test",
            effort: "low",
            sessionId: run.session_id,
            resume: run.attempt > 1,
            timeoutMs: run.timeout_ms,
            jail: { cpu: "100%", mem: "1G", gpu: false },
            workspace: null,
            env: [],
            leaseMs: 60_000,
            run: { requires: parseJson(run.requires, []) },
            ...overrides.get(run.id),
          };
        }),
      });
    }
    if (action === "heartbeat") return send(200, heartbeatRun(db, id, body.workerId, { leaseMs: 60_000, progress: body.progress }));
    if (action === "progress") {
      const ok = appendProgress(db, id, body.workerId, body.lines);
      return send(ok ? 200 : 409, { ok });
    }
    const out = completeRun(db, id, body.workerId, { status: body.status, result: body.result, error: body.error, usage: body.usage });
    return send(out.ok ? 200 : 409, out.ok ? { outcome: out.outcome } : { error: out.reason });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    db,
    url: `http://127.0.0.1:${port}`,
    dir,
    overrides,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeWorker(h: Harness, extra: string[] = [], env: Record<string, string> = {}) {
  const config = loadConfig(
    ["--url", h.url, "--key", KEY, "--worker-id", "w-test", "--jail-run", "passthrough", "--heartbeat-ms", "100", "--progress-ms", "50", "--poll-ms", "50", "--kill-grace-ms", "500", "--scratch-dir", join(h.dir, "scratch"), "--state-dir", join(h.dir, "state"), ...extra],
    { ...env } as NodeJS.ProcessEnv,
  );
  const lines: string[] = [];
  return { worker: new Worker(config, { log: (m: string) => lines.push(m) }), lines };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Claim and run until nothing claimable is left (the worker re-polls after each job). */
async function drain(worker: Worker) {
  while (worker.polling) await sleep(10);
  await worker.pollOnce();
  while (worker.running.size || worker.polling) {
    await Promise.all([...worker.running.values()].map((r: { promise: Promise<unknown> }) => r.promise));
    await sleep(10);
  }
}

function enqueueEcho(db: Database.Database, input: Record<string, unknown>, over: Record<string, unknown> = {}) {
  return insertRun(db, { jobType: "exec:echo", input, executor: "exec", requires: ["exec"], ...over });
}

test("exec job runs, streams progress lines, and completes with the job's result.json", async () => {
  const h = await harness();
  try {
    const id = enqueueEcho(h.db, { message: "hello botley", lines: 3, sleepMs: 80 });
    const { worker } = makeWorker(h, ["--capabilities", "exec"]);
    await drain(worker);
    const run = getRun(h.db, id)!;
    assert.equal(run.status, "ok", run.error ?? "");
    const result = parseJson<{ summary: string; stdoutTail: string }>(run.result, { summary: "", stdoutTail: "" });
    assert.equal(result.summary, "hello botley");
    assert.match(result.stdoutTail, /hello botley/);
    const log = parseJson<Array<{ line: string }>>(run.progress_log, []);
    assert.deepEqual(log.map((l) => l.line), ["step 1 of 3", "step 2 of 3", "step 3 of 3"]);
    assert.equal(existsSync(join(h.dir, "scratch")) ? readdirSync(join(h.dir, "scratch")).length : 0, 0, "scratch dir removed");
  } finally {
    await h.close();
  }
});

test("a failing command reports error with the stderr tail", async () => {
  const h = await harness();
  try {
    const id = enqueueEcho(h.db, { message: "x", fail: true });
    const { worker } = makeWorker(h, ["--capabilities", "exec"]);
    await drain(worker);
    const run = getRun(h.db, id)!;
    assert.equal(run.status, "error");
    assert.match(run.error!, /failing on request/);
  } finally {
    await h.close();
  }
});

test("runs needing a capability the worker lacks stay queued", async () => {
  const h = await harness();
  try {
    const id = enqueueEcho(h.db, { message: "x" }, { requires: ["exec", "gpu"] });
    const { worker } = makeWorker(h, ["--capabilities", "exec"]);
    await drain(worker);
    assert.equal(getRun(h.db, id)!.status, "queued");
  } finally {
    await h.close();
  }
});

test("cancel is delivered on heartbeat and the process group is killed", async () => {
  const h = await harness();
  try {
    const id = enqueueEcho(h.db, { message: "slow", lines: 20, sleepMs: 500 });
    const { worker } = makeWorker(h, ["--capabilities", "exec"]);
    await worker.pollOnce();
    await new Promise((r) => setTimeout(r, 300));
    cancelRun(h.db, id);
    const started = Date.now();
    await Promise.all([...worker.running.values()].map((r: { promise: Promise<unknown> }) => r.promise));
    assert.ok(Date.now() - started < 5000, "stopped promptly");
    assert.equal(getRun(h.db, id)!.status, "cancelled");
  } finally {
    await h.close();
  }
});

test("timeouts kill the job and report timed_out", async () => {
  const h = await harness();
  try {
    const id = enqueueEcho(h.db, { message: "slow", lines: 20, sleepMs: 500 }, { timeoutMs: 1000 });
    const { worker } = makeWorker(h, ["--capabilities", "exec"]);
    await drain(worker);
    const run = getRun(h.db, id)!;
    assert.equal(run.status, "timed_out");
    assert.match(run.error!, /timed out/);
  } finally {
    await h.close();
  }
});

test("graceful shutdown past the grace period reports orphaned and the run is requeued", async () => {
  const h = await harness();
  try {
    const id = enqueueEcho(h.db, { message: "slow", lines: 20, sleepMs: 500 }, { maxAttempts: 2 });
    const { worker } = makeWorker(h, ["--capabilities", "exec", "--grace-ms", "200"]);
    await worker.pollOnce();
    await worker.shutdown("SIGTERM");
    const run = getRun(h.db, id)!;
    assert.equal(run.status, "queued");
    assert.equal(run.attempt, 1);
    assert.match(run.error!, /shutting down/);
  } finally {
    await h.close();
  }
});

test("per-capability concurrency limits claims", async () => {
  const h = await harness();
  try {
    for (let i = 0; i < 3; i++) enqueueEcho(h.db, { message: `m${i}`, lines: 2, sleepMs: 200 });
    const { worker } = makeWorker(h, ["--capabilities", "exec", "--concurrency", "exec=2"]);
    await worker.pollOnce();
    assert.equal(worker.running.size, 2);
    await drain(worker);
    const statuses = h.db.prepare("SELECT status FROM runs ORDER BY id").all().map((r) => (r as { status: string }).status);
    assert.deepEqual(statuses, ["ok", "ok", "ok"]);
  } finally {
    await h.close();
  }
});

test("claude executor: session id on first attempt, --resume on retry when the transcript exists", async () => {
  const h = await harness();
  try {
    const ws = join(h.dir, "ws");
    mkdirSync(join(ws, "artifacts"), { recursive: true });
    const argsLog = join(h.dir, "claude-args.log");
    const fake = join(h.dir, "fake-claude.cjs");
    writeFileSync(
      fake,
      `#!/usr/bin/env node
const fs = require("node:fs");
let stdin = ""; process.stdin.on("data", (d) => (stdin += d)); process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args: process.argv.slice(2), stdin }) + "\\n");
  fs.appendFileSync(process.env.JOB_PROGRESS_FILE, "wrote hello\\n");
  fs.writeFileSync("artifacts/hello.txt", "hi");
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Wrote hello.txt", total_cost_usd: 0.02, num_turns: 3 }));
});`,
    );
    chmodSync(fake, 0o755);
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const id = insertRun(h.db, { jobType: "agent:task", input: { prompt: "x" }, executor: "claude", requires: ["claude"], sessionId, maxAttempts: 2 });
    h.overrides.set(id, { workspace: { id: "ws1", rootPath: ws } });
    const configDir = join(h.dir, "claude-config");
    const { worker } = makeWorker(h, ["--capabilities", "claude", "--claude-bin", fake], {});
    process.env.CLAUDE_CONFIG_DIR = configDir;
    await drain(worker);
    let run = getRun(h.db, id)!;
    assert.equal(run.status, "ok", run.error ?? "");
    const result = parseJson<{ summary: string; files: string[] }>(run.result, { summary: "", files: [] });
    assert.equal(result.summary, "Wrote hello.txt");
    assert.deepEqual(result.files, ["artifacts/hello.txt"]);
    assert.equal(parseJson<{ costUsd: number }>(run.usage, { costUsd: 0 }).costUsd, 0.02);
    assert.equal(parseJson<Array<{ line: string }>>(run.progress_log, [])[0].line, "wrote hello");
    let calls = readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(calls[0].args.includes("--session-id") && calls[0].args.includes(sessionId));
    assert.ok(calls[0].args.includes("--dangerously-skip-permissions"));
    assert.equal(calls[0].stdin, "write a file");

    // Simulate a retry after a lost lease with an existing transcript.
    h.db.prepare("UPDATE runs SET status = 'queued', finished_at = NULL WHERE id = ?").run(id);
    mkdirSync(join(configDir, "projects", "-work"), { recursive: true });
    writeFileSync(join(configDir, "projects", "-work", `${sessionId}.jsonl`), "{}\n");
    await drain(worker);
    run = getRun(h.db, id)!;
    assert.equal(run.attempt, 2);
    calls = readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(calls[1].args.includes("--resume"));
    assert.match(calls[1].stdin, /interrupted/);
  } finally {
    delete process.env.CLAUDE_CONFIG_DIR;
    await h.close();
  }
});

test("LineTail returns only complete new lines; parseClaudeOutput finds the result object", () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-tail-"));
  try {
    const p = join(dir, "progress");
    const t = new LineTail(p);
    assert.deepEqual(t.read(), []);
    writeFileSync(p, "one\ntw");
    assert.deepEqual(t.read(), ["one"]);
    writeFileSync(p, "one\ntwo\n\nthree\n");
    assert.deepEqual(t.read(), ["two", "three"]);
    const retry = new LineTail(p).skipExisting();
    writeFileSync(p, "one\ntwo\n\nthree\nfour\n");
    assert.deepEqual(retry.read(), ["four"]);
    assert.equal(parseClaudeOutput('noise\n{"type":"result","result":"ok","is_error":false}')?.result, "ok");
    assert.equal(parseClaudeOutput("not json"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LineTail caps a line with no newline at the per-line limit and skips the rest of it", () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-tail-"));
  try {
    const p = join(dir, "progress");
    const t = new LineTail(p);
    writeFileSync(p, "x".repeat(200));
    assert.deepEqual(t.read(), []);
    assert.equal(t.partial.length, 200);
    // A megabyte with no newline, read 64 KB at a time: one cut line, and the buffer never grows.
    appendFileSync(p, "y".repeat(1024 * 1024));
    const out: string[] = [];
    for (let i = 0; i < 40; i++) {
      out.push(...t.read());
      assert.ok(t.partial.length <= PROGRESS_LINE_MAX, `partial is ${t.partial.length} chars`);
    }
    assert.equal(out.length, 1);
    assert.equal(out[0].length, PROGRESS_LINE_MAX);
    assert.equal(out[0], "x".repeat(200) + "y".repeat(100));
    // The flood's newline ends the skipped line; the next line reads normally.
    appendFileSync(p, "zzz\nnext line\n");
    assert.deepEqual(t.read(), ["next line"]);
    // A long line that does end in a newline within one read is cut, not skipped.
    appendFileSync(p, `${"w".repeat(5000)}\nafter\n`);
    const cut = t.read();
    assert.deepEqual(cut.map((l) => l.length), [PROGRESS_LINE_MAX, 5]);
    assert.deepEqual(t.flushPartial(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ProgressQueue keeps at most its cap, drops the oldest, and reports the drop in the next batch", () => {
  const q = new ProgressQueue();
  q.push(Array.from({ length: 1000 }, (_, i) => `line ${i}`));
  assert.equal(q.length, PROGRESS_PENDING_MAX);
  assert.equal(q.dropped, 1000 - PROGRESS_PENDING_MAX);
  const first = q.take();
  assert.equal(first[0], `[worker] ${1000 - PROGRESS_PENDING_MAX} progress lines dropped (job wrote them faster than they could be sent)`);
  assert.equal(first[1], `line ${1000 - PROGRESS_PENDING_MAX}`);
  assert.equal(first.length, 51);
  // A failed send goes back in front (without the note); the cap still holds.
  q.requeue(first);
  assert.equal(q.length, PROGRESS_PENDING_MAX);
  assert.equal(q.take()[0], `line ${1000 - PROGRESS_PENDING_MAX}`);
  q.push(Array.from({ length: 500 }, (_, i) => `more ${i}`));
  assert.equal(q.length, PROGRESS_PENDING_MAX);
  assert.match(q.take()[0], /^\[worker\] \d+ progress lines dropped/);
});

test("a job flooding its progress file (many lines per read, one huge line) finishes with bounded progress", async () => {
  const h = await harness();
  try {
    const id = enqueueEcho(h.db, { message: "flood" });
    const script = 'for i in $(seq 3000); do echo "line $i"; done >> "$JOB_PROGRESS_FILE"; head -c 2000000 /dev/zero | tr "\\0" a >> "$JOB_PROGRESS_FILE"; echo >> "$JOB_PROGRESS_FILE"; echo "done" >> "$JOB_PROGRESS_FILE"';
    h.overrides.set(id, { command: ["sh", "-c", script] });
    const { worker } = makeWorker(h, ["--capabilities", "exec"]);
    await drain(worker);
    const run = getRun(h.db, id)!;
    assert.equal(run.status, "ok", run.error ?? "");
    const log = parseJson<Array<{ line: string }>>(run.progress_log, []);
    assert.ok(log.length <= 50);
    assert.ok(log.every((l) => l.line.length <= PROGRESS_LINE_MAX));
    assert.equal(log[log.length - 1].line, "done");
  } finally {
    await h.close();
  }
});

test("JAIL_RUN=passthrough refuses jailed types unless WORKER_ALLOW_UNJAILED=1", async () => {
  const h = await harness();
  delete process.env.WORKER_ALLOW_UNJAILED;
  try {
    const jailed = enqueueEcho(h.db, { message: "nope" });
    const unjailed = enqueueEcho(h.db, { message: "fine" });
    h.overrides.set(unjailed, { jail: null });
    const { worker } = makeWorker(h, ["--capabilities", "exec", "--concurrency", "exec=2"]);
    await drain(worker);
    const refused = getRun(h.db, jailed)!;
    assert.equal(refused.status, "error");
    assert.match(refused.error ?? "", /JAIL_RUN=passthrough/);
    assert.equal(getRun(h.db, unjailed)!.status, "ok");
  } finally {
    process.env.WORKER_ALLOW_UNJAILED = "1";
    await h.close();
  }
});

test("run files live in the worker's state dir, and job-planted symlinks there are not followed", async () => {
  const h = await harness();
  try {
    const secret = join(h.dir, "worker-secret.env");
    writeFileSync(secret, "STRANGER_AGENTS_WORKER_KEY=fg_do_not_leak\n");
    const ws = join(h.dir, "ws");
    mkdirSync(ws);
    // The job swaps its progress and result files for symlinks to a host file.
    const script = `const fs = require("fs");
for (const f of [process.env.JOB_PROGRESS_FILE, process.env.JOB_RESULT_FILE]) { try { fs.unlinkSync(f); } catch {} fs.symlinkSync(${JSON.stringify(secret)}, f); }
console.log(JSON.stringify({ paths: [process.env.JOB_PROGRESS_FILE, process.env.JOB_RESULT_FILE, process.env.JOB_INPUT_FILE] }));`;
    const id = enqueueEcho(h.db, { message: "x" });
    h.overrides.set(id, { command: ["node", "-e", script], workspace: { id: "ws1", rootPath: ws } });
    const { worker } = makeWorker(h, ["--capabilities", "exec"]);
    await drain(worker);
    const run = getRun(h.db, id)!;
    const all = JSON.stringify(run);
    assert.doesNotMatch(all, /fg_do_not_leak/, "host file content never reaches the run");
    assert.match(all, /result\.json.*symlink/, "the worker says why it ignored result.json");
    const paths = JSON.parse(parseJson<{ stdoutTail: string }>(run.result, { stdoutTail: "" }).stdoutTail.trim()).paths as string[];
    const stateWs = join(h.dir, "state", workspaceStateKey(realpathSync(ws)));
    for (const p of paths) assert.ok(p.startsWith(join(stateWs, "runs", String(id), "io") + "/"), `${p} is in the worker-owned io dir`);
    assert.equal(existsSync(join(ws, ".job")), false, "nothing is written into the workspace");
    for (const d of [join(h.dir, "state"), stateWs, join(stateWs, "home"), join(stateWs, "runs", String(id))]) {
      assert.equal(lstatSync(d).mode & 0o777, 0o700, d);
    }
    assert.ok(existsSync(join(stateWs, "runs", String(id), "output.log")));
  } finally {
    await h.close();
  }
});

test("a symlinked workspace path is refused before anything runs", async () => {
  const h = await harness();
  try {
    const real = join(h.dir, "real-ws");
    mkdirSync(real);
    const link = join(h.dir, "ws-link");
    symlinkSync(real, link);
    const id = enqueueEcho(h.db, { message: "x" });
    h.overrides.set(id, { workspace: { id: "ws1", rootPath: link } });
    const { worker } = makeWorker(h, ["--capabilities", "exec"]);
    await drain(worker);
    const run = getRun(h.db, id)!;
    assert.equal(run.status, "error");
    assert.match(run.error!, /symlink/);
  } finally {
    await h.close();
  }
});

test("a state dir that is a symlink is refused", async () => {
  const h = await harness();
  try {
    mkdirSync(join(h.dir, "elsewhere"));
    symlinkSync(join(h.dir, "elsewhere"), join(h.dir, "state"));
    const id = enqueueEcho(h.db, { message: "x" });
    const { worker } = makeWorker(h, ["--capabilities", "exec"]);
    await drain(worker);
    const run = getRun(h.db, id)!;
    assert.equal(run.status, "error");
    assert.match(run.error!, /not a real directory/);
  } finally {
    await h.close();
  }
});

test("LineTail ignores a symlink and does not block on a FIFO", () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-tail-"));
  try {
    writeFileSync(join(dir, "secret"), "do not read\n");
    symlinkSync(join(dir, "secret"), join(dir, "progress"));
    assert.deepEqual(new LineTail(join(dir, "progress")).read(), []);
    execFileSync("mkfifo", [join(dir, "fifo")]);
    assert.deepEqual(new LineTail(join(dir, "fifo")).read(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
