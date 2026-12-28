import { spawn } from "child_process";

const PROVISION_TIMEOUT_MS = 120_000;
const DEFAULT_TEARDOWN_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 5000;
const STDERR_TAIL_CHARS = 300;

/**
 * Per-job disposable workspaces for background skills.
 *
 * SKILL.md frontmatter `workspace: <template-slug>` asks the runner to
 * provision a workspace before the worker starts and tear it down after.
 *
 * Deployment config:
 *   skills:
 *     workspaces:
 *       provision: ["/path/to/provisioner", "new", "--json"]  # argv, no shell
 *       name_prefix: job           # workspace name = <prefix>-<skill>-<job>
 *       keep_on_failure: true      # keep the dir when the worker fails or times out
 *       teardown_timeout_ms: 60000
 *
 * The provisioner is run as `[...provision, "--template", <slug>, "--name", <name>]`
 * and must print one JSON object on stdout:
 *   { "name", "dir", "cwd", "env": {...}, "unset_env": [...], "teardown": [argv...] }
 */

export function workspaceConfig(deployment) {
  const raw = deployment?.skills?.workspaces || {};
  const provision = Array.isArray(raw.provision)
    && raw.provision.length
    && raw.provision.every((a) => typeof a === "string" || typeof a === "number")
    && String(raw.provision[0]).trim()
    ? raw.provision.map(String)
    : null;
  const teardownTimeout = Number(raw.teardown_timeout_ms);
  return {
    provision,
    namePrefix: raw.name_prefix ? String(raw.name_prefix) : "job",
    keepOnFailure: raw.keep_on_failure !== false && raw.keep_on_failure !== "false",
    teardownTimeoutMs: Number.isFinite(teardownTimeout) && teardownTimeout > 0 ? teardownTimeout : DEFAULT_TEARDOWN_TIMEOUT_MS,
  };
}

// Lowercase [a-z0-9-] slug, safe inside a workspace or branch name.
function slugPart(value, max) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "") || "x";
}

export function workspaceName({ prefix = "job", skillName, jobId }) {
  const jobShort = String(jobId || "").split(":").pop();
  return `${slugPart(prefix, 16)}-${slugPart(skillName, 32)}-${slugPart(jobShort, 12)}`;
}

/** Spawn argv without a shell; resolves { code, stdout, stderr, timedOut } and never rejects. */
export function runArgv(argv, { cwd, timeoutMs, env } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer = null;
    let killTimer = null;
    const done = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ code, stdout, stderr, timedOut });
    };
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: cwd || process.cwd(),
        env: env || process.env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
    } catch (err) {
      stderr = `spawn error: ${err.message}`;
      done(1);
      return;
    }
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (err) => {
      stderr += `spawn error: ${err.message}\n`;
      done(1);
    });
    child.on("close", (code) => done(code));
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGTERM"); } catch { /* gone */ }
        killTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* gone */ }
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** Validate the provisioner's stdout against the JSON contract; throws on anything else. */
export function parseProvisionResult(stdout) {
  let data;
  try {
    data = JSON.parse(String(stdout || "").trim());
  } catch {
    throw new Error("provisioner did not print a JSON object on stdout");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("provisioner output is not a JSON object");
  }
  for (const key of ["name", "dir", "cwd"]) {
    if (typeof data[key] !== "string" || !data[key].trim()) {
      throw new Error(`provisioner output is missing string \`${key}\``);
    }
  }
  if (!isStringArray(data.teardown) || !data.teardown.length || !data.teardown[0].trim()) {
    throw new Error("provisioner output is missing a `teardown` argv list");
  }
  const env = data.env ?? {};
  if (!env || typeof env !== "object" || Array.isArray(env)
    || Object.values(env).some((v) => typeof v !== "string")) {
    throw new Error("provisioner output `env` must be an object of strings");
  }
  const unsetEnv = data.unset_env ?? [];
  if (!isStringArray(unsetEnv)) {
    throw new Error("provisioner output `unset_env` must be a list of strings");
  }
  return { name: data.name, dir: data.dir, cwd: data.cwd, env, unsetEnv, teardown: data.teardown };
}

export function stderrTail(text, max = STDERR_TAIL_CHARS) {
  const trimmed = String(text || "").trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed;
}

/** Run the provisioner; resolves { ok: true, workspace } or { ok: false, error, stderr }. */
export async function provisionWorkspace({ config, template, name, cwd }) {
  const argv = [...config.provision, "--template", String(template), "--name", name];
  const result = await runArgv(argv, { cwd, timeoutMs: PROVISION_TIMEOUT_MS });
  if (result.timedOut) {
    return { ok: false, error: `provisioner timed out after ${PROVISION_TIMEOUT_MS / 1000}s`, stderr: stderrTail(result.stderr) };
  }
  if (result.code !== 0) {
    return { ok: false, error: `provisioner exited with code ${result.code}`, stderr: stderrTail(result.stderr) };
  }
  try {
    return { ok: true, workspace: parseProvisionResult(result.stdout) };
  } catch (err) {
    return { ok: false, error: err.message, stderr: stderrTail(result.stderr) };
  }
}

/** Skill env with the workspace's env layered on top and its unset_env keys blanked. */
export function applyWorkspaceEnv(skillEnv, workspace) {
  const env = { ...skillEnv, ...workspace.env, SKILL_WORKSPACE_DIR: workspace.dir };
  // Undefined (not delete) so it also masks the inherited process.env value.
  for (const key of workspace.unsetEnv) env[key] = undefined;
  return env;
}

export async function teardownWorkspace({ workspace, config, cwd, jobId }) {
  const result = await runArgv(workspace.teardown, { cwd, timeoutMs: config.teardownTimeoutMs });
  if (result.code !== 0) {
    console.warn(`[skills] workspace teardown exited job=${jobId} code=${result.code}${result.timedOut ? " (timed out)" : ""} stderr=${stderrTail(result.stderr)}`);
  }
  return result;
}
