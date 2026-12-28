import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { start } from "../src/runtime/skills/runner.js";
import {
  AUTH_PROBE_TTL_MS,
  checkClaudeAuth,
  credentialsProblem,
  detectAuthFailure,
  parseAuthStatus,
  parseTokenCheck,
  resetClaudeAuthCache,
} from "../src/runtime/skills/claude-auth.js";
import { buildClaudeEnv, runnerTokenFile } from "../src/runtime/skills/workers/local-claude.js";

// A fake `claude` on a fake HOME's ~/.local/bin (skillPath() puts it first),
// so the probe and the local-claude worker both hit it and every call is logged.
const home = mkdtempSync(join(tmpdir(), "skill-auth-probe-"));
const bin = join(home, ".local", "bin");
const callLog = join(home, "calls.log");
const statusFile = join(home, "status.out");
const runStderrFile = join(home, "run.err");
const envLog = join(home, "env.log");
const tokenFile = join(home, ".claude-runner-token");
mkdirSync(bin, { recursive: true });
mkdirSync(join(home, ".claude"), { recursive: true });
writeFileSync(join(bin, "claude"), `#!/bin/sh
if [ "$1" = auth ] && [ "$2" = status ]; then
  echo "auth-status" >> "${callLog}"
  cat "${statusFile}"
  exit 0
fi
echo "spawn" >> "${callLog}"
echo "token=\${CLAUDE_CODE_OAUTH_TOKEN:-none} key=\${ANTHROPIC_API_KEY:-none}" > "${envLog}"
echo "argv=$*" >> "${envLog}"
cat >/dev/null
cat "${runStderrFile}" >&2
exit 1
`);
chmodSync(join(bin, "claude"), 0o755);

const savedEnv = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN };
process.env.HOME = home;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
test.after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

const OAUTH_STDERR = "Failed to authenticate: OAuth session expired and could not be refreshed. Please run /login.\n";

function setup({ status, runStderr = OAUTH_STDERR, credentials = { claudeAiOauth: { accessToken: "a", refreshToken: "r" } } }) {
  resetClaudeAuthCache();
  writeFileSync(callLog, "");
  writeFileSync(statusFile, status);
  writeFileSync(runStderrFile, runStderr);
  const credsPath = join(home, ".claude", ".credentials.json");
  if (credentials) writeFileSync(credsPath, JSON.stringify(credentials));
  else if (existsSync(credsPath)) rmSync(credsPath);
}

const calls = () => readFileSync(callLog, "utf8").split("\n").filter(Boolean);

function fakeClient() {
  const posts = [];
  return {
    posts,
    chat: {
      postMessage: async (msg) => { posts.push(msg.text); return { ts: String(posts.length) }; },
      update: async () => ({}),
    },
    files: { uploadV2: async () => ({}) },
  };
}

async function runSkill(client, threadTs = "1.1", deployment = { memory: { enabled: false }, skills: { home } }) {
  const handle = await start({
    deployment,
    userId: "U_TEST_001",
    channelId: "C_TEST_001",
    threadTs,
    client,
    skillName: "synthetic-skill",
    frontmatter: { cache: "false" },
    body: "Produce the report.",
  });
  if (!handle?.id) return handle;
  const code = await new Promise((resolve) => handle.on("close", resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { ...handle, code };
}

test("signed-out probe: one line, zero spawns, and the probe is cached", async () => {
  setup({ status: JSON.stringify({ loggedIn: false }) });
  const first = fakeClient();
  const r1 = await runSkill(first);
  assert.equal(r1.authBlocked, true);
  assert.deepEqual(first.posts, ["_Skipped `synthetic-skill`: the skill runner is signed out of Claude, so nothing ran. An admin needs to re-auth it._"]);

  // Same thread again: no second line. New thread: one line. Still one probe, no spawn.
  const again = fakeClient();
  assert.equal((await runSkill(again)).authBlocked, true);
  assert.equal(again.posts.length, 0);
  const other = fakeClient();
  assert.equal((await runSkill(other, "2.2")).authBlocked, true);
  assert.equal(other.posts.length, 1);
  assert.deepEqual(calls(), ["auth-status"]);
});

test("a run that dies on the OAuth string posts one line and parks later runs without spawning", async () => {
  setup({ status: JSON.stringify({ loggedIn: true, loginExpiresAt: "2099-01-01T00:00:00Z" }) });
  const client = fakeClient();
  const r1 = await runSkill(client, "3.3");
  assert.equal(r1.code, 1);
  const failures = client.posts.filter((t) => /signed out of Claude/.test(t));
  assert.equal(failures.length, 1, client.posts.join("\n"));
  assert.ok(!client.posts.some((t) => /OAuth session expired/.test(t)), "no raw stderr dump");
  assert.deepEqual(calls(), ["auth-status", "spawn"]);

  // Same thread: silent skip. Another thread: one line. Neither spawns.
  const same = fakeClient();
  assert.equal((await runSkill(same, "3.3")).authBlocked, true);
  assert.equal(same.posts.length, 0);
  const next = fakeClient();
  assert.equal((await runSkill(next, "4.4")).authBlocked, true);
  assert.equal(next.posts.length, 1);
  assert.deepEqual(calls(), ["auth-status", "spawn"]);
});

test("an empty refresh token blocks the run even when auth status looks healthy", async () => {
  setup({
    status: JSON.stringify({ loggedIn: true, loginExpiresAt: "2099-01-01T00:00:00Z" }),
    credentials: { claudeAiOauth: { accessToken: "a", refreshToken: "" } },
  });
  const client = fakeClient();
  assert.equal((await runSkill(client, "5.5")).authBlocked, true);
  assert.equal(client.posts.length, 1);
  assert.deepEqual(calls(), []);
});

test("credentialsProblem: missing file or long-lived token is not a problem", () => {
  setup({ status: "{}", credentials: null });
  assert.equal(credentialsProblem({ HOME: home }), null);
  setup({ status: "{}", credentials: { claudeAiOauth: { accessToken: "", refreshToken: "" } } });
  assert.match(credentialsProblem({}), /empty refresh token/);
  assert.equal(credentialsProblem({ CLAUDE_CODE_OAUTH_TOKEN: "x" }), null);
});

test("parseAuthStatus fails open on output it can't read", () => {
  assert.deepEqual(parseAuthStatus('{"loggedIn": true}'), { ok: true });
  assert.equal(parseAuthStatus('{"loggedIn": false}').ok, false);
  assert.equal(parseAuthStatus(OAUTH_STDERR, 1).ok, false);
  assert.equal(parseAuthStatus("", 127).ok, null);
  assert.equal(parseAuthStatus("spawn ETIMEDOUT", 1).ok, null);
  assert.match(detectAuthFailure(`noise\n${OAUTH_STDERR}`), /^Failed to authenticate/);
  assert.equal(detectAuthFailure("bash: jq: command not found"), null);
});

test("checkClaudeAuth re-probes after the 5-minute window", async () => {
  resetClaudeAuthCache();
  let probes = 0;
  const run = async () => { probes += 1; return { code: 0, output: '{"loggedIn": true}' }; };
  const credentials = () => null;
  assert.equal(AUTH_PROBE_TTL_MS, 5 * 60 * 1000);
  await checkClaudeAuth({ now: 0, run, credentials });
  await checkClaudeAuth({ now: AUTH_PROBE_TTL_MS - 1, run, credentials });
  assert.equal(probes, 1);
  await checkClaudeAuth({ now: AUTH_PROBE_TTL_MS, run, credentials });
  assert.equal(probes, 2);
});

// --- skills.workers.local_claude.oauth_token_file (long-lived setup-token) ---

const tokenDeployment = (file = tokenFile) => ({
  memory: { enabled: false },
  skills: { home, workers: { local_claude: { oauth_token_file: file } } },
});

test("runner token: child env gets the token and loses the API key", () => {
  writeFileSync(tokenFile, "sk-ant-oat01-test-token\n");
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-api-should-not-leak";
  try {
    const env = buildClaudeEnv({ FOO: "1" }, { deployment: tokenDeployment() });
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat01-test-token");
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(env.FOO, "1");
    // Not configured: today's behavior (no token injected).
    assert.equal(buildClaudeEnv({}, { deployment: { skills: {} } }).CLAUDE_CODE_OAUTH_TOKEN, undefined);
    // Configured but absent: same fallback.
    assert.equal(buildClaudeEnv({}, { deployment: tokenDeployment(join(home, "nope")) }).CLAUDE_CODE_OAUTH_TOKEN, undefined);
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
    rmSync(tokenFile, { force: true });
  }
  assert.equal(runnerTokenFile({ skills: { workers: { local_claude: { oauth_token_file: "~/.tok" } } } }), join(home, ".tok"));
});

test("parseTokenCheck: 200 ok, 401 signed out, anything else unknown", () => {
  assert.deepEqual(parseTokenCheck(200), { ok: true });
  assert.equal(parseTokenCheck(401).ok, false);
  assert.equal(parseTokenCheck(500).ok, null);
  assert.equal(parseTokenCheck(403).ok, null);
});

test("valid runner token: no auth status call, the spawned claude sees the token", async () => {
  setup({ status: JSON.stringify({ loggedIn: false }), credentials: { claudeAiOauth: { accessToken: "", refreshToken: "" } } });
  writeFileSync(tokenFile, "sk-ant-oat01-good");
  const deployment = tokenDeployment();
  let checks = 0;
  // Seed the probe cache the runner reads (same source, inside the window).
  await checkClaudeAuth({ deployment, verifyToken: async (t) => { checks += 1; assert.equal(t, "sk-ant-oat01-good"); return parseTokenCheck(200); } });
  const client = fakeClient();
  const r = await runSkill(client, "6.6", deployment);
  assert.equal(r.authBlocked, undefined);
  assert.equal(checks, 1);
  assert.deepEqual(calls(), ["spawn"], "token mode skips auth status and the credentials-file check");
  const [envLine, argvLine] = readFileSync(envLog, "utf8").trim().split("\n");
  assert.equal(envLine, "token=sk-ant-oat01-good key=none");
  assert.ok(argvLine.startsWith("argv=-p") && !argvLine.includes("sk-ant"), "token stays off the command line");
  rmSync(tokenFile, { force: true });
});

test("invalid runner token: the existing single signed-out line, no spawn", async () => {
  setup({ status: JSON.stringify({ loggedIn: true }) });
  writeFileSync(tokenFile, "sk-ant-oat01-expired");
  const deployment = tokenDeployment();
  await checkClaudeAuth({ deployment, verifyToken: async () => parseTokenCheck(401) });
  const client = fakeClient();
  assert.equal((await runSkill(client, "7.7", deployment)).authBlocked, true);
  assert.deepEqual(client.posts, ["_Skipped `synthetic-skill`: the skill runner is signed out of Claude, so nothing ran. An admin needs to re-auth it._"]);
  const again = fakeClient();
  assert.equal((await runSkill(again, "7.7", deployment)).authBlocked, true);
  assert.equal(again.posts.length, 0);
  assert.deepEqual(calls(), []);
  rmSync(tokenFile, { force: true });
});

test("a rotated token file re-probes at once; a missing file falls back to the login probe", async () => {
  resetClaudeAuthCache();
  const deployment = tokenDeployment();
  const seen = [];
  const verifyToken = async (t) => { seen.push(t); return parseTokenCheck(t.endsWith("old") ? 401 : 200); };
  let statusRuns = 0;
  const run = async () => { statusRuns += 1; return { code: 0, output: '{"loggedIn": true}' }; };
  const credentials = () => null;
  writeFileSync(tokenFile, "sk-ant-oat01-old");
  assert.equal((await checkClaudeAuth({ deployment, now: 0, verifyToken, run, credentials })).ok, false);
  writeFileSync(tokenFile, "sk-ant-oat01-new");
  assert.equal((await checkClaudeAuth({ deployment, now: 1, verifyToken, run, credentials })).ok, true);
  assert.deepEqual(seen, ["sk-ant-oat01-old", "sk-ant-oat01-new"]);
  rmSync(tokenFile, { force: true });
  assert.equal((await checkClaudeAuth({ deployment, now: 2, verifyToken, run, credentials })).ok, true);
  assert.equal(statusRuns, 1);
  assert.ok(!JSON.stringify(await checkClaudeAuth({ deployment, now: 3, verifyToken, run, credentials })).includes("sk-ant"), "cache never holds the token");
});

test("API-key override: the probe follows the run's credential, so a dead token file can't block", async () => {
  setup({ status: JSON.stringify({ loggedIn: true }) });
  writeFileSync(tokenFile, "sk-ant-oat01-expired");
  const saved = process.env.STRANGER_AGENTS_GATEWAY_SKILLS_USE_API_KEY;
  process.env.STRANGER_AGENTS_GATEWAY_SKILLS_USE_API_KEY = "1";
  try {
    const deployment = tokenDeployment();
    let tokenChecks = 0;
    const auth = await checkClaudeAuth({ deployment, verifyToken: async () => { tokenChecks += 1; return parseTokenCheck(401); } });
    assert.equal(auth.ok, true);
    assert.equal(tokenChecks, 0);
    const client = fakeClient();
    assert.equal((await runSkill(client, "8.8", deployment)).authBlocked, undefined);
    assert.match(readFileSync(envLog, "utf8"), /^token=none /);
  } finally {
    if (saved === undefined) delete process.env.STRANGER_AGENTS_GATEWAY_SKILLS_USE_API_KEY;
    else process.env.STRANGER_AGENTS_GATEWAY_SKILLS_USE_API_KEY = saved;
    rmSync(tokenFile, { force: true });
  }
});
