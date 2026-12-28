// Spawn a job command, inside worker/jail/jail-run.sh or directly (jail: false / JAIL_RUN=passthrough).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// setpriv --pdeathsig makes the launched process get SIGTERM if the worker dies (even
// SIGKILL), so jail-run.sh tears its jail down instead of running on unsupervised.
const SETPRIV = ["/usr/bin/setpriv", "/bin/setpriv"].find((p) => existsSync(p)) || null;

// Host env names never passed to unjailed jobs (provider keys stay with the worker).
const DROP_ENV = /^(STRANGER_AGENTS_|WORKER_|ANTHROPIC_|OPENAI_|CLAUDECODE$|BASH_ENV$|ENV$)/;

function hostPath() {
  const extra = [join(homedir(), ".local/bin"), join(homedir(), ".npm-global/bin"), "/usr/local/bin"].filter((p) => existsSync(p));
  return [...extra, process.env.PATH || "/usr/bin:/bin"].join(":");
}

/** Environment for an unjailed job: the worker's env minus worker/provider secrets, plus job vars. */
export function unjailedEnv(jobEnv) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!DROP_ENV.test(k) && v !== undefined) env[k] = v;
  env.PATH = hostPath();
  return { ...env, ...jobEnv };
}

/**
 * JAIL_RUN=passthrough would run a jail:true type (claude with skipped permissions, member-queued
 * work) on the host with the worker's login and network. Refused unless WORKER_ALLOW_UNJAILED=1
 * (tests/dev). Returns the refusal reason, or null.
 */
export function unjailedRefusal(jobJail, jailRun) {
  if (!jobJail || jailRun !== "passthrough" || process.env.WORKER_ALLOW_UNJAILED === "1") return null;
  return "this job type runs in the jail, but the worker has JAIL_RUN=passthrough (set WORKER_ALLOW_UNJAILED=1 to allow it on a dev box)";
}

/**
 * Start argv. Returns { child, done: Promise<{code, signal}>, kill(reason) }.
 * The child gets its own process group so kill() reaches the whole tree.
 */
export function startProcess({ argv, cwd, env, stdin, jail, jailRun, killGraceMs, onStdout, onStderr }) {
  let cmd;
  let args;
  let spawnEnv;
  if (jail && jailRun !== "passthrough") {
    cmd = jailRun;
    args = ["--workspace", cwd, "--cpu", jail.cpu, "--mem", jail.mem];
    if (jail.state) args.push("--state", jail.state);
    if (jail.io) args.push("--io", jail.io);
    if (jail.egressLog) args.push("--egress-log", jail.egressLog);
    if (jail.claude) args.push("--claude");
    for (const m of jail.mounts || []) args.push("--ro-bind-extra", `${m.source}:${m.target}`);
    if (jail.gpu) args.push("--gpu");
    for (const [k, v] of Object.entries(env)) args.push("--env", `${k}=${v}`);
    args.push("--", ...argv);
    spawnEnv = { ...process.env, PATH: hostPath() };
    for (const k of Object.keys(spawnEnv)) if (/^(STRANGER_AGENTS_|WORKER_)/.test(k)) delete spawnEnv[k];
  } else {
    cmd = argv[0];
    args = argv.slice(1);
    spawnEnv = unjailedEnv(env);
  }
  if (SETPRIV) {
    args = ["--pdeathsig", "TERM", "--", cmd, ...args];
    cmd = SETPRIV;
  }
  const child = spawn(cmd, args, { cwd, env: spawnEnv, stdio: ["pipe", "pipe", "pipe"], detached: true });
  child.stdin.on("error", () => {});
  try {
    if (stdin !== undefined && stdin !== null) child.stdin.write(stdin);
    child.stdin.end();
  } catch { /* spawn failed; the error event reports it */ }
  child.stdout.on("data", (d) => onStdout?.(d.toString()));
  child.stderr.on("data", (d) => onStderr?.(d.toString()));
  let killTimer = null;
  const done = new Promise((resolve) => {
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      resolve({ code, signal });
    };
    child.on("close", finish);
    child.on("error", (err) => {
      onStderr?.(`spawn error: ${err.message}\n`);
      finish(127, null);
    });
  });
  const signalGroup = (sig) => {
    try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
  };
  const kill = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    signalGroup("SIGTERM");
    killTimer = setTimeout(() => signalGroup("SIGKILL"), killGraceMs);
  };
  return { child, done, kill };
}
