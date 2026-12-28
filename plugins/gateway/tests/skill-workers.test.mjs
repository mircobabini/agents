import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveModel as resolveLocalModel } from "../src/runtime/skills/workers/local-claude.js";
import { getModelDefinition } from "../src/providers/catalog.js";
import {
  createWorker,
  createWorkerOfKind,
  registerWorkerKind,
} from "../src/runtime/skills/workers/index.js";
import {
  ApiWorker,
  buildSkillShellEnv,
  resolveApiModel,
  runBashCommand,
} from "../src/runtime/skills/workers/api.js";
import { LocalClaudeWorker } from "../src/runtime/skills/workers/local-claude.js";
import { detectQuotaFailure, start } from "../src/runtime/skills/runner.js";

test("worker selection: frontmatter pin wins, then by_tag, then default", () => {
  const deployment = { skills: { workers: { default: "local-claude", by_tag: { research: "api" } } } };

  const pinned = createWorker({ deployment, skillName: "s", frontmatter: { worker: "api" } });
  assert.ok(pinned instanceof ApiWorker);

  const byTag = createWorker({ deployment, skillName: "s", frontmatter: { tags: ["research"] } });
  assert.ok(byTag instanceof ApiWorker);

  const fallthrough = createWorker({ deployment, skillName: "s", frontmatter: {} });
  assert.ok(fallthrough instanceof LocalClaudeWorker);
});

test("createWorkerOfKind instantiates by kind and rejects unknown kinds", () => {
  assert.ok(createWorkerOfKind("api", {}) instanceof ApiWorker);
  assert.ok(createWorkerOfKind("local-claude", {}) instanceof LocalClaudeWorker);
  assert.throws(() => createWorkerOfKind("nope", {}), /Unknown worker kind/);
});

test("quota detection (single source for parking and fallback) matches CLI/API wording, not skill errors", () => {
  for (const s of [
    "You've hit your session limit · resets 7:20pm (UTC)",
    "You have hit your usage limit.",
    "The AI backend is out of credits or over its quota.",
    "You exceeded your current quota, please check your plan and billing details.",
    "Your credit balance is too low to access the Anthropic API.",
    "API Error: 400 You have reached your specified API usage limits.",
    "Claude usage limit reached. Your limit will reset at 2026-08-20 18:00 UTC.",
    "API Error: 429 {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\"}}",
  ]) {
    assert.ok(detectQuotaFailure(s), s);
  }
  for (const s of [
    "Error: EXAMPLE_SERVICE_URL not configured",
    "bash: jq: command not found",
    "TypeError: Cannot read properties of undefined",
    "",
  ]) {
    assert.equal(detectQuotaFailure(s), null, s || "(empty)");
  }
});

test("api model aliases resolve to catalog ids; catalog ids pass through", () => {
  assert.equal(resolveApiModel("sonnet"), "claude-sonnet-5-5");
  assert.equal(resolveApiModel("z-ai/glm-5.1"), "z-ai/glm-5.1");
  assert.equal(resolveApiModel(undefined), "claude-sonnet-5-5");
});

test("api model aliases match local-claude and exist in the catalog", () => {
  // A quota fallback from local-claude to the api worker must not drop a
  // generation for the same frontmatter alias.
  for (const alias of ["haiku", "sonnet", "opus"]) {
    const apiId = resolveApiModel(alias);
    assert.equal(apiId, resolveLocalModel(alias), `alias ${alias}`);
    assert.ok(getModelDefinition(apiId), `${apiId} is in the catalog`);
  }
});

test("api worker closes 1 with stderr on an unknown model, without throwing", async () => {
  const worker = new ApiWorker({ skillName: "t" });
  const stderr = [];
  worker.on("stderr", (c) => stderr.push(c));
  const closed = new Promise((resolve) => worker.once("close", resolve));
  await worker.start({ prompt: "hi", model: "not-a-real-model" });
  assert.equal(await closed, 1);
  assert.match(stderr.join(""), /Unknown model/);
});

test("bash tool: captures exit code and output, never rejects", async () => {
  const ok = await runBashCommand("echo hello");
  assert.equal(ok.exit_code, 0);
  assert.match(ok.stdout, /hello/);

  const fail = await runBashCommand("exit 3");
  assert.equal(fail.exit_code, 3);
});

test("bash tool: an aborted signal stops the running command promptly", async () => {
  const controller = new AbortController();
  const began = Date.now();
  setTimeout(() => controller.abort(), 100);
  const result = await runBashCommand("sleep 30 & sleep 30; wait", { signal: controller.signal });
  assert.equal(result.exit_code, 130);
  assert.equal(result.note, "command cancelled");
  assert.ok(Date.now() - began < 5000, "command kept running after abort");
});

test("bash tool: provider credentials are not visible to the model-driven shell", async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-test-not-a-real-key";
  try {
    assert.equal(buildSkillShellEnv({ SKILL_DIR: "/tmp/x" }).ANTHROPIC_API_KEY, undefined);
    const result = await runBashCommand('echo "key=${ANTHROPIC_API_KEY:-unset} dir=$SKILL_DIR"', { env: { SKILL_DIR: "/tmp/x" } });
    assert.match(result.stdout, /key=unset dir=\/tmp\/x/);
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  }
});

test("bash tool: shell profile and BASH_ENV cannot re-export provider credentials", async () => {
  const home = mkdtempSync(join(tmpdir(), "skill-shell-home-"));
  const exportLine = 'export ANTHROPIC_API_KEY="sk-test-from-profile"\n';
  for (const file of [".profile", ".bash_profile", ".bashrc", "bash-env.sh"]) writeFileSync(join(home, file), exportLine);
  const saved = { key: process.env.ANTHROPIC_API_KEY, bashEnv: process.env.BASH_ENV };
  process.env.ANTHROPIC_API_KEY = "sk-test-not-a-real-key";
  process.env.BASH_ENV = join(home, "bash-env.sh");
  try {
    const result = await runBashCommand('echo "key=${ANTHROPIC_API_KEY:-unset}"', { env: { HOME: home } });
    assert.match(result.stdout, /key=unset/);
  } finally {
    for (const [name, value] of [["ANTHROPIC_API_KEY", saved.key], ["BASH_ENV", saved.bashEnv]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

// --- Runner quota fallback, with stub worker kinds -------------------------
// These tests share the runner's in-memory quota park, so they run in order.

const workerScript = { primary: [], fallback: [] };

function stubWorkerKind(slot) {
  return class StubWorker extends EventEmitter {
    async start(args) {
      const behavior = workerScript[slot].shift();
      assert.ok(behavior, `unexpected start of the ${slot} worker`);
      behavior.startArgs = args;
      setImmediate(() => {
        if (behavior.stdout) this.emit("stdout", behavior.stdout);
        if (behavior.stderr) this.emit("stderr", behavior.stderr);
        this.emit("close", behavior.code);
      });
      return { started: Date.now() };
    }
    async kill() { return false; }
  };
}
registerWorkerKind("stub-primary", stubWorkerKind("primary"));
registerWorkerKind("stub-fallback", stubWorkerKind("fallback"));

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

async function runSkill(client, frontmatter = { worker: "stub-primary", cache: "false" }) {
  const handle = await start({
    deployment: {
      memory: { enabled: false },
      skills: {
        home: tmpdir(),
        workers: { quota_fallback: { worker: "stub-fallback", model: "fallback-model" } },
      },
    },
    userId: "U_TEST_001",
    channelId: "C_TEST_001",
    threadTs: "1.1",
    client,
    skillName: "synthetic-skill",
    frontmatter,
    body: "Produce the report.",
  });
  if (!handle?.id) return handle;
  const code = await new Promise((resolve) => handle.on("close", resolve));
  return { ...handle, code };
}

test("runner: an unknown api model fails without a progress note", async () => {
  const client = fakeClient();
  const result = await runSkill(client, { worker: "api", model: "not-a-real-model", cache: "false" });
  assert.equal(result.code, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!client.posts.some((t) => /Still working/.test(t)), client.posts.join("\n"));
});

test("runner: a non-quota failure does not trigger the fallback", async () => {
  workerScript.primary.push({ code: 1, stderr: "bash: jq: command not found" });
  const client = fakeClient();
  const result = await runSkill(client);
  assert.equal(result.code, 1);
  assert.equal(workerScript.fallback.length, 0);
  assert.ok(client.posts.some((t) => /exited with code 1/.test(t)));
});

test("runner: primary quota death retries once on the fallback and parks the primary", async () => {
  const fallbackRun = { code: 0, stdout: "FALLBACK REPORT" };
  workerScript.primary.push({ code: 1, stderr: "Claude usage limit reached. Your limit will reset at 2099-01-01 00:00 UTC." });
  workerScript.fallback.push(fallbackRun);
  const client = fakeClient();
  const result = await runSkill(client);
  assert.equal(result.code, 0);
  assert.equal(fallbackRun.startArgs.model, "fallback-model");
  assert.ok(client.posts.some((t) => /retrying on the fallback worker/.test(t)));
  assert.ok(client.posts.some((t) => /FALLBACK REPORT/.test(t)));
});

test("runner: while the primary is parked, runs start on the fallback directly", async () => {
  const fallbackRun = { code: 0, stdout: "DIRECT FALLBACK REPORT" };
  workerScript.fallback.push(fallbackRun);
  const client = fakeClient();
  const result = await runSkill(client);
  assert.equal(result.code, 0);
  assert.equal(workerScript.primary.length, 0);
  assert.equal(fallbackRun.startArgs.model, "fallback-model");
  assert.ok(client.posts.some((t) => /running on the fallback worker/.test(t)));
  assert.ok(client.posts.some((t) => /DIRECT FALLBACK REPORT/.test(t)));
});

test("runner: a fallback that also runs out of quota parks every run", async () => {
  workerScript.fallback.push({ code: 1, stderr: "Your credit balance is too low to access the API." });
  const client = fakeClient();
  const failed = await runSkill(client);
  assert.equal(failed.code, 1);
  assert.ok(client.posts.some((t) => /ran out of Claude quota/.test(t)));

  const next = fakeClient();
  const skipped = await runSkill(next);
  assert.equal(skipped.blocked, true);
  assert.ok(next.posts.some((t) => /^_Skipped/.test(t)));
});
