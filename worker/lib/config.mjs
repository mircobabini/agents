// Worker configuration from env vars, overridable by --flags.
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));

function flag(argv, name) {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
}

/** "claude=3,render=1" → { claude: 3, render: 1 } */
export function parseConcurrency(raw) {
  const out = {};
  for (const part of String(raw || "").split(",")) {
    const [k, v] = part.split("=").map((s) => s.trim());
    const n = Number.parseInt(v, 10);
    if (k && Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}

export function parseList(raw) {
  return String(raw || "").split(",").map((s) => s.trim()).filter(Boolean);
}

export function loadConfig(argv = process.argv.slice(2), env = process.env) {
  const get = (name, envName, def) => flag(argv, name) ?? env[envName] ?? def;
  const url = String(get("url", "STRANGER_AGENTS_URL", "http://127.0.0.1:3017")).replace(/\/+$/, "");
  const key = get("key", "STRANGER_AGENTS_WORKER_KEY", "");
  const capabilities = parseList(get("capabilities", "WORKER_CAPABILITIES", "claude,exec"));
  const concurrency = parseConcurrency(get("concurrency", "WORKER_CONCURRENCY", ""));
  const defaultConcurrency = Number.parseInt(get("default-concurrency", "WORKER_DEFAULT_CONCURRENCY", "1"), 10) || 1;
  for (const cap of capabilities) concurrency[cap] ??= defaultConcurrency;
  const jailRun = get("jail-run", "JAIL_RUN", join(HERE, "..", "jail", "jail-run.sh"));
  return {
    url,
    key,
    workerId: String(get("worker-id", "WORKER_ID", hostname().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64))),
    capabilities,
    concurrency,
    maxTotal: Number.parseInt(get("max-total", "WORKER_MAX_TOTAL", "0"), 10) || Object.values(concurrency).reduce((a, b) => a + b, 0),
    jailRun: jailRun === "passthrough" ? "passthrough" : resolve(jailRun),
    pollMs: Number.parseInt(get("poll-ms", "WORKER_POLL_MS", "5000"), 10) || 5000,
    heartbeatMs: Number.parseInt(get("heartbeat-ms", "WORKER_HEARTBEAT_MS", "15000"), 10) || 15000,
    progressFlushMs: Number.parseInt(get("progress-ms", "WORKER_PROGRESS_MS", "3000"), 10) || 3000,
    graceMs: Number.parseInt(get("grace-ms", "WORKER_GRACE_MS", "120000"), 10) || 120000,
    killGraceMs: Number.parseInt(get("kill-grace-ms", "WORKER_KILL_GRACE_MS", "10000"), 10) || 10000,
    scratchDir: resolve(String(get("scratch-dir", "WORKER_SCRATCH_DIR", join(tmpdir(), "agents-worker")))),
    // Jail HOMEs, run io dirs and logs: worker-owned, outside every workspace (same default as jail-run.sh).
    stateDir: resolve(String(get("state-dir", "JOBS_STATE_DIR", join(homedir(), ".local", "state", "agents-jobs")))),
    claudeBin: String(get("claude-bin", "WORKER_CLAUDE_BIN", "claude")),
    tailBytes: Number.parseInt(get("tail-bytes", "WORKER_TAIL_BYTES", "16384"), 10) || 16384,
    once: argv.includes("--once"),
  };
}
