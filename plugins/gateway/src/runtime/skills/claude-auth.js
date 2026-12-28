import { execFile } from "child_process";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { buildClaudeEnv } from "./workers/local-claude.js";
import { claudeConfigDir } from "./progress.js";

// Pre-flight check for `local-claude` skill runs. A signed-out runner used to
// spawn every queued skill just to die in ~2s with "OAuth session expired",
// posting a stack tail per run. The probe result is cached so a burst of runs
// costs one `claude auth status`, and the signed-out line is posted once per
// thread while the result stands.

export const AUTH_PROBE_TTL_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15_000;

const AUTH_FAILURE_PATTERNS = [
  /OAuth session expired/i,
  /OAuth token (?:has )?expired/i,
  /Failed to authenticate/i,
  /could not be refreshed/i,
  /Not logged in/i,
  /Please run \/login/i,
  /Invalid API key/i,
  /OAuth access token is invalid/i,
];

let cached = null; // { ok, reason, at }
const alerted = new Set(); // channel:thread already told in this probe window

export function detectAuthFailure(text) {
  if (!text) return null;
  const s = String(text);
  if (!AUTH_FAILURE_PATTERNS.some((re) => re.test(s))) return null;
  const line = s.split("\n").find((l) => AUTH_FAILURE_PATTERNS.some((re) => re.test(l))) || s;
  return line.trim().slice(0, 200);
}

// `claude auth status` prints JSON; anything we can't read is "unknown" so a
// probe bug never blocks skills that would have run fine.
export function parseAuthStatus(output, exitCode = 0) {
  const text = String(output || "");
  const brace = text.indexOf("{");
  if (brace !== -1) {
    try {
      const j = JSON.parse(text.slice(brace));
      if (j.loggedIn === true) return { ok: true };
      if (j.loggedIn === false) return { ok: false, reason: "claude auth status reports loggedIn=false" };
    } catch { /* fall through */ }
  }
  const failure = detectAuthFailure(text);
  if (failure) return { ok: false, reason: failure };
  return { ok: exitCode === 0 ? true : null, reason: exitCode === 0 ? undefined : `claude auth status exited ${exitCode}` };
}

// The 2026-12-07 outage: the credentials file was rewritten with an empty
// refresh token while `auth status` still looked healthy.
export function credentialsProblem(env = buildClaudeEnv()) {
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return null; // long-lived token, file unused
  let raw;
  try {
    raw = readFileSync(join(claudeConfigDir(env), ".credentials.json"), "utf8");
  } catch {
    return null; // no file: API-key host or nothing to inspect
  }
  try {
    const oauth = JSON.parse(raw)?.claudeAiOauth;
    if (!oauth) return null;
    if (!oauth.refreshToken) return "Claude credentials have an empty refresh token";
    if (!oauth.accessToken) return "Claude credentials have an empty access token";
    return null;
  } catch {
    return "Claude credentials file is unreadable";
  }
}

function runAuthStatus(env = buildClaudeEnv()) {
  return new Promise((resolve) => {
    execFile("claude", ["auth", "status"], { env, timeout: PROBE_TIMEOUT_MS }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ code, output: [stdout, stderr].filter(Boolean).join("\n") });
    });
  });
}

// `claude auth status` says loggedIn for any CLAUDE_CODE_OAUTH_TOKEN, even a
// garbage one, so a runner token is checked against the API instead. Listing
// models is free and answers 401 for a bad or expired token (checked
// 2026-12-25). Only a 401 counts as signed out: other statuses and network
// errors are "unknown" so an API hiccup never blocks skills.
export function parseTokenCheck(status) {
  if (status === 200) return { ok: true };
  if (status === 401) return { ok: false, reason: "the runner's Claude token was rejected (401); it is invalid or expired" };
  return { ok: null, reason: `token check returned ${status}` };
}

async function verifyRunnerToken(token) {
  try {
    const res = await fetch("https://api.anthropic.com/v1/models?limit=1", {
      headers: { authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return parseTokenCheck(res.status);
  } catch (err) {
    return { ok: null, reason: `token check failed: ${err.message}` };
  }
}

// Which auth the cached result describes; a swapped token file or a switch
// back to the login re-probes at once instead of waiting out the window.
// Hashed so the token itself is never held outside the env it goes into.
function authSource(token) {
  return token ? `token:${createHash("sha256").update(token).digest("hex").slice(0, 16)}` : "login";
}

/** { ok: true|false|null, reason } — cached for AUTH_PROBE_TTL_MS. */
export async function checkClaudeAuth({
  deployment,
  now = Date.now(),
  run = runAuthStatus,
  credentials = credentialsProblem,
  verifyToken = verifyRunnerToken,
} = {}) {
  // Probe exactly the credential the run will get: buildClaudeEnv decides
  // token vs. login vs. the API-key override for both.
  const env = buildClaudeEnv({}, { deployment });
  const token = env.CLAUDE_CODE_OAUTH_TOKEN;
  const source = authSource(token);
  if (cached && cached.source === source && now - cached.at < AUTH_PROBE_TTL_MS) return cached;
  let result;
  if (token) {
    result = await verifyToken(token);
  } else {
    const fileProblem = credentials(env);
    if (fileProblem) {
      result = { ok: false, reason: fileProblem };
    } else {
      const { code, output } = await run(env);
      result = parseAuthStatus(output, code);
    }
  }
  setCached({ ...result, source, at: now });
  if (result.ok === false) console.warn(`[skills] claude auth probe failed: ${result.reason}`);
  return cached;
}

/** A run that died on an auth error marks the runner signed out until the next probe window. */
export function noteAuthFailure(reason, now = Date.now()) {
  if (cached && cached.ok === false && now - cached.at < AUTH_PROBE_TTL_MS) return;
  setCached({ ok: false, reason, source: cached?.source, at: now });
}

/** True the first time a thread is told about the current signed-out state. */
export function shouldAlertThread(channelId, threadTs) {
  const key = `${channelId}:${threadTs || ""}`;
  if (alerted.has(key)) return false;
  alerted.add(key);
  return true;
}

export function signedOutText(skillName) {
  return `_Skipped \`${skillName}\`: the skill runner is signed out of Claude, so nothing ran. An admin needs to re-auth it._`;
}

// Each fresh result opens a new window: a thread hears at most once per window.
function setCached(next) {
  alerted.clear();
  cached = next;
}

export function resetClaudeAuthCache() {
  cached = null;
  alerted.clear();
}
