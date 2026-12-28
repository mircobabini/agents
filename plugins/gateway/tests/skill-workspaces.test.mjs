import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { start } from "../src/runtime/skills/runner.js";
import { registerWorkerKind } from "../src/runtime/skills/workers/index.js";
import { discoverSkills } from "../src/runtime/skills/discover.js";
import { applyWorkspaceEnv, parseProvisionResult, workspaceName } from "../src/runtime/skills/workspace.js";

const PROVISIONER = fileURLToPath(new URL("./fixtures/fake-workspace-provisioner.mjs", import.meta.url));

// Each entry is one expected worker start: { code, stdout, timeout }; startArgs is recorded on it.
const workerScript = [];
const workerStarts = [];
registerWorkerKind("ws-stub", class extends EventEmitter {
  async start(args) {
    workerStarts.push(args);
    const behavior = workerScript.shift();
    assert.ok(behavior, "unexpected worker start");
    setImmediate(() => {
      if (behavior.stdout) this.emit("stdout", behavior.stdout);
      if (behavior.timeout) this.emit("timeout");
      setImmediate(() => this.emit("close", behavior.code));
    });
    return { started: Date.now() };
  }
  async kill() { return false; }
});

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

function setup(t, { mode = "ok", workspaces = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "skill-ws-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, "calls.jsonl");
  writeFileSync(log, "");
  const deployment = {
    memory: { enabled: false },
    skills: {
      home: root,
      workspaces: {
        provision: [process.execPath, PROVISIONER, "--log", log, "--mode", mode, "--root", root],
        name_prefix: "bg",
        ...workspaces,
      },
    },
  };
  const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { root, log, deployment, calls };
}

async function run(deployment, { frontmatter = {}, client = fakeClient() } = {}) {
  workerStarts.length = 0;
  const handle = await start({
    deployment,
    userId: "U_TEST_001",
    channelId: "C_TEST_001",
    threadTs: "1.1",
    client,
    skillName: "synthetic-skill",
    frontmatter: { worker: "ws-stub", cache: "false", workspace: "example-template", ...frontmatter },
    body: "Produce the report.",
  });
  const code = handle?.id ? await new Promise((resolve) => handle.on("close", resolve)) : undefined;
  return { handle, code, client };
}

test("workspaceName builds <prefix>-<skill>-<job suffix> from slug-safe parts", () => {
  assert.equal(workspaceName({ prefix: "bg", skillName: "PR Review", jobId: "U1:pr-review:1700000000000:ab12cd" }), "bg-pr-review-ab12cd");
});

test("parseProvisionResult rejects output that breaks the contract", () => {
  const good = { name: "n", dir: "/d", cwd: "/d/repo", env: { A: "1" }, unset_env: ["B"], teardown: ["rm", "-r", "/d"] };
  assert.deepEqual(parseProvisionResult(JSON.stringify(good)).unsetEnv, ["B"]);
  assert.throws(() => parseProvisionResult("not json"), /JSON/);
  assert.throws(() => parseProvisionResult("[]"), /object/);
  assert.throws(() => parseProvisionResult(JSON.stringify({ ...good, dir: "" })), /dir/);
  assert.throws(() => parseProvisionResult(JSON.stringify({ ...good, teardown: [] })), /teardown/);
  assert.throws(() => parseProvisionResult(JSON.stringify({ ...good, env: { A: 1 } })), /env/);
  assert.throws(() => parseProvisionResult(JSON.stringify({ ...good, unset_env: "B" })), /unset_env/);
});

test("applyWorkspaceEnv layers the workspace env over the skill env and blanks unset keys", () => {
  const env = applyWorkspaceEnv({ A: "skill", B: "skill", C: "skill" }, { dir: "/d", env: { A: "ws" }, unsetEnv: ["B", "PATH_X"] });
  assert.equal(env.A, "ws");
  assert.equal(env.C, "skill");
  assert.equal(env.SKILL_WORKSPACE_DIR, "/d");
  assert.ok("B" in env && env.B === undefined);
  assert.ok("PATH_X" in env && env.PATH_X === undefined);
});

test("runner: a workspace skill runs inside the provisioned dir and tears it down on exit 0", async (t) => {
  const { root, deployment, calls } = setup(t);
  workerScript.push({ code: 0, stdout: "Report done." });
  const { handle, code, client } = await run(deployment, { frontmatter: { cwd: "/ignored" } });
  assert.equal(code, 0);
  assert.equal(workerStarts.length, 1);

  const [provision, teardown, ...rest] = calls();
  assert.equal(rest.length, 0);
  const jobShort = handle.id.split(":").pop();
  const name = `bg-synthetic-skill-${jobShort}`;
  assert.deepEqual(provision.argv.slice(-4), ["--template", "example-template", "--name", name]);
  assert.equal(provision.cwd, root);

  const dir = join(root, name);
  const args = workerStarts[0];
  assert.equal(args.cwd, join(dir, "repo"));
  assert.equal(args.env.WS_EXTRA, "from-workspace");
  assert.equal(args.env.BASH_DEFAULT_TIMEOUT_MS, "1", "workspace env wins over the skill env");
  assert.equal(args.env.SKILL_WORKSPACE_DIR, dir);
  assert.ok("SKILL_DIR" in args.env && args.env.SKILL_DIR === undefined);
  assert.ok("WS_TEST_UNSET_ME" in args.env && args.env.WS_TEST_UNSET_ME === undefined);

  assert.deepEqual(teardown.argv, ["teardown", "--log", join(root, "calls.jsonl"), "--mode", "ok", "--dir", dir]);
  assert.ok(client.posts.some((p) => p.includes("Report done.")));
  assert.ok(!client.posts.some((p) => p.includes("Workspace kept")));
});

test("runner: a failed workspace run keeps the dir and says so", async (t) => {
  const { deployment, calls } = setup(t);
  workerScript.push({ code: 2, stdout: "boom" });
  const { code, client } = await run(deployment);
  assert.equal(code, 2);
  assert.equal(calls().length, 1, "no teardown call");
  const failure = client.posts.find((p) => p.includes("exited with code 2"));
  assert.match(failure, /Workspace kept for inspection: `[^`]+bg-synthetic-skill-/);
});

test("runner: keep_on_failure false tears down a failed run", async (t) => {
  const { deployment, calls } = setup(t, { workspaces: { keep_on_failure: false } });
  workerScript.push({ code: 2, stdout: "boom" });
  const { client } = await run(deployment);
  const all = calls();
  assert.equal(all.length, 2);
  assert.equal(all[1].argv[0], "teardown");
  assert.ok(!client.posts.some((p) => p.includes("Workspace kept")));
});

test("runner: a timed-out workspace run keeps the dir and notes it in the timeout message", async (t) => {
  const { deployment, calls } = setup(t);
  workerScript.push({ code: null, timeout: true });
  const { client } = await run(deployment);
  assert.equal(calls().length, 1, "no teardown call");
  const timeoutPost = client.posts.find((p) => p.includes("timed out"));
  assert.match(timeoutPost, /Workspace kept for inspection: /);
});

test("runner: a failing teardown is logged but does not fail the job", async (t) => {
  const { deployment, calls } = setup(t, { mode: "teardown-fail" });
  workerScript.push({ code: 0, stdout: "Report done." });
  const { code, client } = await run(deployment);
  assert.equal(code, 0);
  assert.equal(calls().length, 2);
  assert.ok(client.posts.some((p) => p.includes("Report done.")));
});

for (const [mode, pattern] of [
  ["fail", /exited with code 3[\s\S]*template not found: nope/],
  ["bad-json", /did not print a JSON object/],
]) {
  test(`runner: provision failure (${mode}) posts an error and never starts the worker`, async (t) => {
    const { deployment } = setup(t, { mode });
    const { code, client } = await run(deployment);
    assert.equal(code, 1);
    assert.equal(workerStarts.length, 0);
    assert.equal(client.posts.length, 1);
    assert.match(client.posts[0], /failed to provision/);
    assert.match(client.posts[0], pattern);
  });
}

test("runner: a workspace skill without a configured provisioner fails without running", async () => {
  const { handle, client } = await run({ memory: { enabled: false }, skills: { home: tmpdir() } });
  assert.equal(handle.misconfigured, true);
  assert.equal(workerStarts.length, 0);
  assert.match(client.posts[0], /no workspace provisioner configured/);
});

test("runner: killing a job while it provisions tears the workspace down and never starts the worker", async (t) => {
  const { deployment, calls } = setup(t, { mode: "slow" });
  workerStarts.length = 0;
  const handle = await start({
    deployment, userId: "U_TEST_001", channelId: "C_TEST_001", threadTs: "1.1", client: fakeClient(),
    skillName: "synthetic-skill", frontmatter: { worker: "ws-stub", cache: "false", workspace: "example-template" },
    body: "Produce the report.",
  });
  const closed = new Promise((resolve) => handle.on("close", resolve));
  assert.equal(await handle.kill(), true);
  assert.equal(await closed, null);
  assert.equal(workerStarts.length, 0);
  assert.deepEqual(calls().map((c) => c.argv[0]), ["--log", "teardown"]);
});

test("runner: the exec worker gets the workspace cwd and env, with unset_env removed", async (t) => {
  const { root, deployment, calls } = setup(t);
  const script = join(root, "report.mjs");
  writeFileSync(script, `console.log("ENV " + JSON.stringify({ cwd: process.cwd(), extra: process.env.WS_EXTRA, hasUnset: "WS_TEST_UNSET_ME" in process.env, ws: process.env.SKILL_WORKSPACE_DIR }));`);
  process.env.WS_TEST_UNSET_ME = "leak";
  t.after(() => { delete process.env.WS_TEST_UNSET_ME; });
  const client = fakeClient();
  const handle = await start({
    deployment, userId: "U_TEST_001", channelId: "C_TEST_001", threadTs: "1.1", client,
    skillName: "synthetic-skill",
    frontmatter: { worker: "exec", command: [process.execPath, script], cache: "false", workspace: "example-template" },
    body: "",
  });
  assert.equal(await new Promise((resolve) => handle.on("close", resolve)), 0);
  const out = client.posts.find((p) => p.startsWith("ENV "));
  const report = JSON.parse(out.slice(4));
  const dir = join(root, `bg-synthetic-skill-${handle.id.split(":").pop()}`);
  assert.equal(report.cwd, join(dir, "repo"));
  assert.equal(report.extra, "from-workspace");
  assert.equal(report.hasUnset, false);
  assert.equal(report.ws, dir);
  assert.equal(calls().length, 2);
  assert.ok(existsSync(dir), "the fake teardown leaves the dir; real provisioners remove it");
});

test("runner: dry run mentions the workspace template", async () => {
  process.env.STRANGER_AGENTS_GATEWAY_SKILLS_DRY_RUN = "1";
  try {
    const { client } = await run({ memory: { enabled: false }, skills: { home: tmpdir() } });
    assert.match(client.posts[0], /workspace: example-template/);
  } finally {
    delete process.env.STRANGER_AGENTS_GATEWAY_SKILLS_DRY_RUN;
  }
});

test("discoverSkills exposes the workspace template on the skill record", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "skill-ws-discover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "with-ws.md"), "---\nname: with-ws\nexecution: background\nworkspace: example-template\n---\nBody\n");
  writeFileSync(join(dir, "plain.md"), "---\nname: plain\nexecution: background\n---\nBody\n");
  const skills = await discoverSkills(dir);
  assert.equal(skills.find((s) => s.name === "with-ws").workspace, "example-template");
  assert.equal(skills.find((s) => s.name === "plain").workspace, null);
});
