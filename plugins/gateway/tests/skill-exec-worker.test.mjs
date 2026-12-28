import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ExecWorker, resolveCommand, paramEnv } from "../src/runtime/skills/workers/exec.js";
import { registerWorkerKind, resolveWorkerKind } from "../src/runtime/skills/workers/index.js";
import { start, buildExecInput } from "../src/runtime/skills/runner.js";
import { parseFrontmatter } from "../src/runtime/skills/discover.js";

const ECHO_SCRIPT = `
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  const input = JSON.parse(raw || "{}");
  console.log("REPORT " + JSON.stringify({
    params: input.params,
    user: input.user,
    thread: input.thread,
    envTarget: process.env.SKILL_PARAM_TARGET,
    envUser: process.env.SKILL_USER_ID,
    hasAnthropicKey: "ANTHROPIC_API_KEY" in process.env,
    hasOpenAiKey: "OPENAI_API_KEY" in process.env,
    keptVar: process.env.EXEC_TEST_KEEP,
    argv: process.argv.slice(2),
  }));
  process.exit(input.params?.FAIL ? 3 : 0);
});
`;

function makeSkill(t) {
  const dir = mkdtempSync(join(tmpdir(), "exec-skill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts", "echo.mjs"), ECHO_SCRIPT);
  return dir;
}

function fakeClient() {
  const posts = [];
  return {
    posts,
    chat: {
      postMessage: async (msg) => { posts.push(msg); return { ts: String(posts.length) }; },
      update: async () => ({}),
      delete: async () => ({}),
    },
    reactions: { add: async () => ({}), remove: async () => ({}) },
  };
}

function runToClose(handle) {
  return new Promise((resolve) => handle.on("close", resolve));
}

test("resolveCommand substitutes placeholders and anchors relative programs to the skill dir", () => {
  assert.deepEqual(
    resolveCommand(["node", "{{SKILL_DIR}}/run.mjs", "--home={{AGENT_HOME}}"], { skillDir: "/s", agentHome: "/h" }),
    ["node", "/s/run.mjs", "--home=/h"],
  );
  assert.deepEqual(resolveCommand(["scripts/run.sh", "scripts/x"], { skillDir: "/s" }), ["/s/scripts/run.sh", "scripts/x"]);
  assert.deepEqual(resolveCommand("bin/tool", { skillDir: "/s" }), ["/s/bin/tool"]);
  assert.throws(() => resolveCommand(undefined), /command/);
  assert.throws(() => resolveCommand([]), /command/);
  assert.throws(() => resolveCommand([{ a: 1 }]), /command/);
});

test("frontmatter flow and block lists both parse into a command argv", () => {
  const flow = parseFrontmatter('---\nworker: exec\ncommand: [node, "{{SKILL_DIR}}/scripts/run.mjs"]\n---\nbody').frontmatter;
  assert.equal(flow.worker, "exec");
  assert.deepEqual(flow.command, ["node", "{{SKILL_DIR}}/scripts/run.mjs"]);
  const block = parseFrontmatter("---\nworker: exec\ncommand:\n  - node\n  - scripts/run.mjs\n---\n").frontmatter;
  assert.deepEqual(block.command, ["node", "scripts/run.mjs"]);
});

test("paramEnv uppercases and sanitizes names and skips empty values", () => {
  assert.deepEqual(paramEnv({ target: "a b", "dry-run": 1, gone: null }), {
    SKILL_PARAM_TARGET: "a b",
    SKILL_PARAM_DRY_RUN: "1",
  });
});

test("worker kind: frontmatter beats by_tag beats deployment default", () => {
  const deployment = { skills: { workers: { default: "local-claude", by_tag: { ops: "exec" } } } };
  assert.equal(resolveWorkerKind({ deployment, frontmatter: {} }), "local-claude");
  assert.equal(resolveWorkerKind({ deployment, frontmatter: { tags: ["ops"] } }), "exec");
  assert.equal(resolveWorkerKind({ deployment, frontmatter: { tags: ["ops"], worker: "local-claude" } }), "local-claude");
  assert.equal(resolveWorkerKind({ deployment: {}, frontmatter: { worker: "exec" } }), "exec");
});

test("buildExecInput drops skill proposal/progress chatter from the thread", () => {
  const input = buildExecInput({
    skillName: "demo", params: { TARGET: "x" }, userId: "U1", userName: "Botley", platform: "slack",
    threadContext: [
      { role: "user", user_name: "Botley", content: "please run it on acme-widget" },
      { role: "assistant", content: "Sounds like you want the `demo` skill. React with :+1: to run it." },
      { role: "assistant", content: "_Still working on `demo`..._" },
    ],
  });
  assert.deepEqual(input.thread, [{ role: "user", user: "Botley", content: "please run it on acme-widget" }]);
  assert.deepEqual(input.user, { id: "U1", name: "Botley" });
});

test("ExecWorker keeps request text out of argv and the shell", async (t) => {
  const dir = makeSkill(t);
  const worker = new ExecWorker({ frontmatter: { command: ["node", "{{SKILL_DIR}}/scripts/echo.mjs", "--fixed"] } });
  const out = [];
  worker.on("stdout", (c) => out.push(c));
  const closed = new Promise((resolve) => worker.on("close", resolve));
  const hostile = "acme; echo PWNED $(id) `id`";
  await worker.start({ cwd: dir, env: { SKILL_DIR: dir }, input: { params: { TARGET: hostile } } });
  assert.equal(await closed, 0);
  const report = JSON.parse(out.join("").replace(/^REPORT /, ""));
  assert.deepEqual(report.argv, ["--fixed"]);
  assert.equal(report.params.TARGET, hostile);
  assert.equal(report.envTarget, hostile);
});

test("ExecWorker times out and kills a hung command", async (t) => {
  const dir = makeSkill(t);
  writeFileSync(join(dir, "scripts", "hang.mjs"), "setInterval(() => {}, 1000);");
  const worker = new ExecWorker({ frontmatter: { command: ["node", "{{SKILL_DIR}}/scripts/hang.mjs"] } });
  let timedOut = false;
  worker.on("timeout", () => { timedOut = true; });
  const closed = new Promise((resolve) => worker.on("close", resolve));
  await worker.start({ cwd: dir, env: { SKILL_DIR: dir }, timeoutMs: 200, input: {} });
  await closed;
  assert.equal(timedOut, true);
});

test("runner posts exec stdout as the reply and passes user + thread on stdin", async (t) => {
  const dir = makeSkill(t);
  const client = fakeClient();
  const handle = await start({
    deployment: { skills: { home: dir }, memory: { enabled: false } },
    userId: "U1", userName: "Botley",
    skillName: "demo-exec", params: { TARGET: "acme-widget" },
    channelId: "C1", threadTs: "1.0", client, platform: "slack",
    frontmatter: { worker: "exec", command: ["node", "{{SKILL_DIR}}/scripts/echo.mjs"], cache: "false", output_format: "raw" },
    body: "ignored by exec workers",
    skillFile: join(dir, "SKILL.md"),
    threadContext: [{ role: "user", user_name: "Botley", content: "run demo on acme-widget" }],
  });
  assert.equal(await runToClose(handle), 0);
  const reply = client.posts.map((p) => p.text || "").find((text) => text.includes("REPORT "));
  assert.ok(reply, `no REPORT reply in ${JSON.stringify(client.posts)}`);
  const report = JSON.parse(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1));
  assert.equal(report.params.TARGET, "acme-widget");
  assert.equal(report.envUser, "U1");
  assert.equal(report.thread[0].content, "run demo on acme-widget");
});

test("runner reports a non-zero exec exit instead of posting it as success", async (t) => {
  const dir = makeSkill(t);
  const client = fakeClient();
  const handle = await start({
    deployment: { skills: { home: dir }, memory: { enabled: false } },
    userId: "U1", skillName: "demo-exec", params: { FAIL: "1" },
    channelId: "C1", threadTs: "1.0", client, platform: "slack",
    frontmatter: { worker: "exec", command: ["node", "{{SKILL_DIR}}/scripts/echo.mjs"], cache: "false" },
    skillFile: join(dir, "SKILL.md"),
  });
  assert.equal(await runToClose(handle), 3);
  assert.ok(client.posts.some((p) => /exited with code 3/.test(p.text || "")));
});

test("runner refuses an exec skill with no command without starting a job", async () => {
  const client = fakeClient();
  const result = await start({
    deployment: { skills: {}, memory: { enabled: false } },
    userId: "U1", skillName: "broken", params: {},
    channelId: "C1", threadTs: "1.0", client, platform: "slack",
    frontmatter: { worker: "exec", cache: "false" },
  });
  assert.equal(result.misconfigured, true);
  assert.match(client.posts[0].text, /misconfigured.*Nothing ran/);
});

test("exec is a built-in worker kind that cannot be re-registered", () => {
  assert.throws(() => registerWorkerKind("exec", class {}), /built-in/);
});

test("runner never retries an exec skill on the quota fallback worker", async () => {
  registerWorkerKind("exec-test-fallback", class {
    on() {}
    async start() { throw new Error("quota fallback must not start for exec skills"); }
  });
  const client = fakeClient();
  const quotaText = "Claude usage limit reached. Your limit will reset at 2099-01-01 00:00 UTC.";
  const handle = await start({
    deployment: {
      skills: { home: tmpdir(), workers: { quota_fallback: { worker: "exec-test-fallback", model: "m" } } },
      memory: { enabled: false },
    },
    userId: "U1", skillName: "quota-shaped-exec", params: {},
    channelId: "C1", threadTs: "1.0", client, platform: "slack",
    frontmatter: { worker: "exec", command: ["node", "-e", `console.error(${JSON.stringify(quotaText)}); process.exit(1)`], cache: "false" },
  });
  assert.equal(await runToClose(handle), 1);
  const texts = client.posts.map((p) => p.text || "");
  assert.ok(texts.some((t) => /exited with code 1/.test(t)), texts.join("\n"));
  assert.ok(!texts.some((t) => /fallback worker|ran out of Claude quota/.test(t)), texts.join("\n"));
});

test("exec env drops provider secrets but keeps other gateway env", async (t) => {
  const dir = makeSkill(t);
  const saved = { a: process.env.ANTHROPIC_API_KEY, o: process.env.OPENAI_API_KEY, k: process.env.EXEC_TEST_KEEP };
  process.env.ANTHROPIC_API_KEY = "sk-ant-test";
  process.env.OPENAI_API_KEY = "sk-test";
  process.env.EXEC_TEST_KEEP = "yes";
  t.after(() => {
    for (const [k, v] of [["ANTHROPIC_API_KEY", saved.a], ["OPENAI_API_KEY", saved.o], ["EXEC_TEST_KEEP", saved.k]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  const worker = new ExecWorker({ frontmatter: { command: ["node", "{{SKILL_DIR}}/scripts/echo.mjs"] } });
  let out = "";
  worker.on("stdout", (d) => { out += d; });
  const closed = new Promise((r) => worker.on("close", r));
  await worker.start({ cwd: dir, env: { SKILL_DIR: dir }, input: { params: {} } });
  await closed;
  const report = JSON.parse(out.slice(out.indexOf("REPORT ") + 7));
  assert.equal(report.hasAnthropicKey, false);
  assert.equal(report.hasOpenAiKey, false);
  assert.equal(report.keptVar, "yes");
});
