// Execute one claimed run: prepare the run's state dir, spawn, heartbeat, stream progress, complete.
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { startProcess, unjailedRefusal } from "./spawn.mjs";
import { ensurePrivateDir, readRegularNoFollow } from "./safe-fs.mjs";

const INPUT_ENV_MAX = 64 * 1024;
const OUTPUT_LOG_MAX = 5 * 1024 * 1024;
const RESULT_FILE_MAX = 256 * 1024;
const RUN_DIR_KEEP_MS = 14 * 24 * 3600_000;
// Matches the app's per-line cap (lib/jobs/store.ts PROGRESS_LINE_MAX); longer lines are cut there anyway.
export const PROGRESS_LINE_MAX = 300;
// Lines waiting to be sent; past this the oldest are dropped.
export const PROGRESS_PENDING_MAX = 200;
const PROGRESS_BATCH = 50;

function tail(buf, n) {
  return buf.length > n ? buf.slice(buf.length - n) : buf;
}

/**
 * Reads lines appended to a file since the last call (no-follow: a symlinked file reads as empty).
 * Lines are cut at maxLine: an unterminated line longer than that is emitted cut and the rest of
 * it skipped up to its newline, so the buffered partial line never grows past maxLine.
 */
export class LineTail {
  constructor(path, { maxLine = PROGRESS_LINE_MAX } = {}) {
    this.path = path;
    this.offset = 0;
    this.partial = "";
    this.skipping = false;
    this.maxLine = maxLine;
    /** False when the last read stopped before the end of the file. */
    this.eof = true;
  }
  read() {
    this.eof = true;
    try {
      const head = readRegularNoFollow(this.path, { offset: 0, maxBytes: 0 });
      if (!head) return [];
      if (head.size < this.offset) this.offset = 0;
      if (head.size === this.offset) return [];
      const got = readRegularNoFollow(this.path, { offset: this.offset, maxBytes: 64 * 1024 });
      if (!got) return [];
      this.offset += got.buf.length;
      this.eof = this.offset >= head.size;
      const parts = got.buf.toString("utf8").split("\n");
      const tailPart = parts.pop() ?? "";
      const out = [];
      for (const part of parts) {
        if (this.skipping) this.skipping = false;
        else out.push(this.partial + part.slice(0, this.maxLine));
        this.partial = "";
      }
      if (!this.skipping) {
        this.partial = (this.partial + tailPart).slice(0, this.maxLine + 1);
        if (this.partial.length > this.maxLine) {
          out.push(this.partial.slice(0, this.maxLine));
          this.partial = "";
          this.skipping = true;
        }
      }
      return out.map((l) => l.slice(0, this.maxLine).trim()).filter(Boolean);
    } catch {
      return [];
    }
  }
  /** Start after what's already there (a retry shouldn't re-send the last attempt's lines). */
  skipExisting() {
    try { this.offset = readRegularNoFollow(this.path, { offset: 0, maxBytes: 0 })?.size ?? 0; } catch { this.offset = 0; }
    return this;
  }
  flushPartial() {
    const rest = this.partial.trim();
    this.partial = "";
    this.skipping = false;
    return rest ? [rest] : [];
  }
}

/** Bounded FIFO of progress lines waiting to be sent: past `max`, the oldest are dropped and counted. */
export class ProgressQueue {
  constructor(max = PROGRESS_PENDING_MAX) {
    this.max = max;
    this.lines = [];
    this.dropped = 0;
    this.reported = 0;
  }
  get length() {
    return this.lines.length;
  }
  push(lines) {
    this.lines.push(...lines);
    this.trim();
  }
  /** Up to n lines to send, led by a note when lines were dropped since the last batch. */
  take(n = PROGRESS_BATCH) {
    const batch = this.lines.splice(0, n);
    if (this.dropped > this.reported) {
      batch.unshift(`[worker] ${this.dropped - this.reported} progress lines dropped (job wrote them faster than they could be sent)`);
      this.reported = this.dropped;
    }
    return batch;
  }
  /** Put back a batch that failed to send (ahead of newer lines; the cap still applies). */
  requeue(lines) {
    this.lines.unshift(...lines.filter((l) => !l.startsWith("[worker] ")));
    this.trim();
  }
  trim() {
    const over = this.lines.length - this.max;
    if (over > 0) {
      this.lines.splice(0, over);
      this.dropped += over;
    }
  }
}

const isRealDir = (p) => { try { const st = lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } };
const isRealFile = (p) => { try { return lstatSync(p).isFile(); } catch { return false; } };

/** Find an existing claude session transcript for --resume (lstat only: the config dir is job-writable). */
export function claudeSessionExists(configDir, sessionId) {
  const projects = join(configDir, "projects");
  if (!sessionId || !isRealDir(projects)) return false;
  try {
    return readdirSync(projects, { withFileTypes: true }).some((d) => d.isDirectory() && isRealFile(join(projects, d.name, `${sessionId}.jsonl`)));
  } catch {
    return false;
  }
}

function listChangedArtifacts(root, sinceMs) {
  const dir = join(root, "artifacts");
  const out = [];
  const walk = (d) => {
    if (out.length >= 50) return;
    let entries = [];
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try { if (lstatSync(p).mtimeMs >= sinceMs - 1000) out.push(relative(root, p)); } catch { /* raced */ }
      }
    }
  };
  if (isRealDir(dir)) walk(dir);
  return out;
}

/** Per-workspace jail state key: sha256 of the workspace's real path (jail-run.sh computes the same). */
export function workspaceStateKey(realRoot) {
  return createHash("sha256").update(realRoot).digest("hex").slice(0, 16);
}

/**
 * Worker-owned directories for one run, outside the workspace:
 *   <state>/<key>/home        the jail's HOME (claude sessions; persists per workspace)
 *   <state>/<key>/runs/<id>/  output.log, egress.log, and io/ (bound at /job: input.json, progress, result.json)
 */
export function prepareRunState(stateDir, realRoot, runId, { scratch = false } = {}) {
  ensurePrivateDir(stateDir);
  const wsState = ensurePrivateDir(join(stateDir, scratch ? `scratch-${runId}-${process.pid}` : workspaceStateKey(realRoot)));
  ensurePrivateDir(join(wsState, "home"));
  const runs = ensurePrivateDir(join(wsState, "runs"));
  const runDir = join(runs, String(runId));
  rmSync(runDir, { recursive: true, force: true });
  ensurePrivateDir(runDir);
  const io = ensurePrivateDir(join(runDir, "io"));
  pruneRunDirs(runs, runDir);
  return { wsState, home: join(wsState, "home"), runDir, io, outputLog: join(runDir, "output.log"), egressLog: join(runDir, "egress.log") };
}

function pruneRunDirs(runs, keep) {
  try {
    for (const name of readdirSync(runs)) {
      const p = join(runs, name);
      if (p === keep) continue;
      const st = lstatSync(p);
      if (st.isDirectory() && Date.now() - st.mtimeMs > RUN_DIR_KEEP_MS) rmSync(p, { recursive: true, force: true });
    }
  } catch { /* best effort */ }
}

function claudeArgs(job, config, resume) {
  const args = ["-p", "--model", job.model];
  if (job.effort) args.push("--effort", job.effort);
  args.push("--dangerously-skip-permissions", "--disallowedTools", "Skill", "--output-format", "json");
  if (job.sessionId) args.push(resume ? "--resume" : "--session-id", job.sessionId);
  return [job.jail && config.jailRun !== "passthrough" ? "claude" : config.claudeBin, ...args];
}

const RESUME_NOTE =
  "Your previous attempt at this job was interrupted (worker restart or lost lease). " +
  "Check the workspace for what you already did, then continue from where you left off and finish the task. " +
  "The reporting rules from the original brief still apply.";

/** Parse `claude -p --output-format json` stdout. */
export function parseClaudeOutput(stdout) {
  const text = stdout.trim();
  const start = text.lastIndexOf('{"type":"result"');
  const candidate = start >= 0 ? text.slice(start) : text;
  try {
    const data = JSON.parse(candidate);
    if (data && typeof data === "object" && data.type === "result") return data;
  } catch { /* not JSON */ }
  return null;
}

function cleanupScratch(scratch, state) {
  rmSync(scratch, { recursive: true, force: true });
  rmSync(state.wsState, { recursive: true, force: true });
}

/**
 * Run one job to completion and report it. Returns the status sent.
 * `signal` aborts the run (worker shutdown) and reports it orphaned.
 */
export async function runJob(job, { client, config, log, signal }) {
  const id = job.id;
  const startedAt = Date.now();
  const jailed = Boolean(job.jail) && config.jailRun !== "passthrough";
  const refused = unjailedRefusal(job.jail, config.jailRun);
  if (refused) {
    log(`run ${id}: refused: ${refused}`);
    await client.complete(id, { status: "error", error: `worker refused the run: ${refused}` }).catch(() => {});
    return "error";
  }
  let scratch = null;
  let root = job.workspace?.rootPath;
  if (!root) {
    mkdirSync(config.scratchDir, { recursive: true });
    scratch = mkdtempSync(join(config.scratchDir, `run-${id}-`));
    root = scratch;
  }
  let state;
  try {
    if (lstatSync(root).isSymbolicLink()) throw new Error(`workspace ${root} is a symlink`);
    root = realpathSync(root);
    state = prepareRunState(config.stateDir, root, id, { scratch: Boolean(scratch) });
  } catch (e) {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    log(`run ${id}: cannot prepare: ${e.message}`);
    await client.complete(id, { status: "error", error: `worker could not prepare the run: ${e.message}` }).catch(() => {});
    return "error";
  }
  const ioSeen = jailed ? "/job" : state.io;
  const progressHost = join(state.io, "progress");
  const resultHost = join(state.io, "result.json");
  const outputLog = state.outputLog;
  const inputJson = JSON.stringify(job.input ?? {});
  writeFileSync(join(state.io, "input.json"), inputJson, { flag: "wx", mode: 0o600 });
  if (jailed) log(`run ${id}: jail state ${state.runDir} (egress log ${state.egressLog})`);

  const env = {
    JOB_RUN_ID: String(id),
    JOB_TYPE: job.type,
    JOB_ATTEMPT: String(job.attempt),
    JOB_PROGRESS_FILE: `${ioSeen}/progress`,
    JOB_RESULT_FILE: `${ioSeen}/result.json`,
    JOB_INPUT_FILE: `${ioSeen}/input.json`,
    ...(inputJson.length <= INPUT_ENV_MAX ? { JOB_INPUT: inputJson } : {}),
    ...(jailed ? {} : { JOB_WORKSPACE: root }),
  };
  for (const name of job.env || []) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }

  let argv;
  let stdin = null;
  if (job.executor === "claude") {
    const configDir = jailed ? join(state.home, ".claude") : process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const resume = Boolean(job.resume && claudeSessionExists(configDir, job.sessionId));
    argv = claudeArgs(job, config, resume);
    stdin = resume ? RESUME_NOTE : job.prompt;
    log(`run ${id}: claude ${job.model}${job.effort ? `/${job.effort}` : ""}${resume ? " (resume)" : ""}${jailed ? " [jail]" : " [no jail]"}`);
  } else if (job.executor === "exec") {
    argv = job.command;
    stdin = inputJson;
    log(`run ${id}: exec ${argv[0]}${jailed ? " [jail]" : " [no jail]"}`);
  } else {
    await client.complete(id, { status: "error", error: `worker cannot run executor ${job.executor}` }).catch(() => {});
    if (scratch) cleanupScratch(scratch, state);
    return "error";
  }

  let stdout = "";
  let stderr = "";
  let logBytes = 0;
  const capture = (which) => (chunk) => {
    if (which === "out") stdout = tail(stdout + chunk, Math.max(config.tailBytes, 512 * 1024));
    else stderr = tail(stderr + chunk, config.tailBytes);
    if (logBytes < OUTPUT_LOG_MAX) {
      try { appendFileSync(outputLog, chunk); logBytes += chunk.length; } catch { /* disk */ }
    }
  };

  const proc = startProcess({
    argv,
    cwd: root,
    env,
    stdin,
    jail: jailed ? { ...job.jail, state: state.wsState, io: state.io, egressLog: state.egressLog, claude: job.executor === "claude" } : null,
    jailRun: config.jailRun,
    killGraceMs: config.killGraceMs,
    onStdout: capture("out"),
    onStderr: capture("err"),
  });

  let stopReason = null; // "cancelled" | "timed_out" | "orphaned" | "lost"
  const stop = (reason) => {
    if (stopReason) return;
    stopReason = reason;
    log(`run ${id}: stopping (${reason})`);
    proc.kill();
  };
  const onAbort = () => stop("orphaned");
  signal?.addEventListener("abort", onAbort, { once: true });

  const progressTail = new LineTail(progressHost).skipExisting();
  const pending = new ProgressQueue();
  // Up to maxReads × 64 KB per call (1 MB while running); the queue keeps only the newest lines.
  const collect = (maxReads = 16) => {
    for (let i = 0; i < maxReads; i++) {
      pending.push(progressTail.read());
      if (progressTail.eof) break;
    }
  };
  const flushProgress = async () => {
    collect();
    if (!pending.length) return;
    const lines = pending.take();
    try {
      const res = await client.progress(id, lines);
      if (res?.cancel) stop("cancelled");
    } catch (e) {
      if (e.status === 409) stop("lost");
      else pending.requeue(lines);
    }
  };

  let lastHeartbeatOk = Date.now();
  const heartbeat = async () => {
    collect();
    const lines = pending.take();
    try {
      const hb = await client.heartbeat(id, lines);
      lastHeartbeatOk = Date.now();
      if (hb.cancel) stop(hb.ok ? "cancelled" : "lost");
    } catch (e) {
      pending.requeue(lines);
      log(`run ${id}: heartbeat failed: ${e.message}`);
      if (Date.now() - lastHeartbeatOk > (job.leaseMs || 90_000)) stop("lost");
    }
  };
  const progressTimer = setInterval(() => void flushProgress(), config.progressFlushMs);
  const heartbeatTimer = setInterval(() => void heartbeat(), config.heartbeatMs);
  const timeoutTimer = setTimeout(() => stop("timed_out"), job.timeoutMs);

  const { code, signal: exitSignal } = await proc.done;
  clearInterval(progressTimer);
  clearInterval(heartbeatTimer);
  clearTimeout(timeoutTimer);
  signal?.removeEventListener("abort", onAbort);
  collect(256);
  pending.push(progressTail.flushPartial());
  // Send what's left (at most the queue's cap) so the last lines, not the oldest, reach the app.
  for (let i = 0; pending.length && stopReason !== "lost" && i < 5; i++) {
    try { await client.progress(id, pending.take()); } catch { break; }
  }

  let fileResult = {};
  try {
    const got = readRegularNoFollow(resultHost, { maxBytes: RESULT_FILE_MAX + 1 });
    if (got && got.size > RESULT_FILE_MAX) stderr += `\n[worker] result.json is over ${RESULT_FILE_MAX} bytes; ignored`;
    else if (got && got.buf.length) fileResult = JSON.parse(got.buf.toString("utf8")) || {};
  } catch (e) {
    stderr += `\n[worker] could not read result.json: ${e.message}`;
  }

  let status = code === 0 ? "ok" : "error";
  let error = null;
  let usage = null;
  const result = { ...fileResult };
  if (job.executor === "claude") {
    const out = parseClaudeOutput(stdout);
    if (out) {
      usage = {
        costUsd: out.total_cost_usd ?? null,
        numTurns: out.num_turns ?? null,
        durationMs: out.duration_ms ?? null,
        model: job.model,
        usage: out.usage ?? null,
      };
      if (out.is_error) status = "error";
      if (!result.summary && typeof out.result === "string") result.summary = out.result.slice(0, 4000);
      if (out.is_error) error = String(out.result || out.subtype || "claude reported an error").slice(0, 2000);
    } else {
      result.stdoutTail = tail(stdout, config.tailBytes);
    }
  } else {
    if (!result.summary && stdout.trim()) result.summary = tail(stdout.trim(), 2000);
    result.stdoutTail = tail(stdout, config.tailBytes);
  }
  if (stderr.trim()) result.stderrTail = tail(stderr, config.tailBytes);
  if (!Array.isArray(result.files) && !scratch) {
    const changed = listChangedArtifacts(root, startedAt);
    if (changed.length) result.files = changed;
  }
  // A job that reports {"ok": false} in its result file failed, whatever its exit code.
  if (status === "ok" && fileResult && fileResult.ok === false) {
    status = "error";
    error = String(fileResult.summary || fileResult.error || "the job reported ok: false").slice(0, 2000);
  }
  if (status === "error" && !error) error = tail(stderr.trim(), 2000) || `exit code ${code}${exitSignal ? ` (${exitSignal})` : ""}`;
  if (stopReason === "timed_out") { status = "timed_out"; error = `timed out after ${Math.round(job.timeoutMs / 1000)}s`; }
  if (stopReason === "cancelled") { status = "cancelled"; error = "cancelled"; }
  if (stopReason === "orphaned") { status = "orphaned"; error = "worker shutting down"; }

  if (scratch) cleanupScratch(scratch, state);
  if (stopReason === "lost") {
    log(`run ${id}: lease lost; not reporting`);
    return "lost";
  }
  try {
    const res = await client.complete(id, { status, result, error, usage });
    log(`run ${id}: ${status}${res?.outcome && res.outcome !== "finished" ? ` → ${res.outcome}` : ""} in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  } catch (e) {
    log(`run ${id}: complete failed: ${e.message}`);
  }
  return status;
}
