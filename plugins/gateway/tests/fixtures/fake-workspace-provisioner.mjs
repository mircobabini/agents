// Test stand-in for a workspace provisioner: logs each call, prints the JSON contract.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const log = opt("--log");
appendFileSync(log, `${JSON.stringify({ argv: args, cwd: process.cwd() })}\n`);

const mode = opt("--mode") || "ok";
if (args[0] === "teardown") {
  if (mode === "teardown-fail") {
    process.stderr.write("worktree is dirty, keeping it\n");
    process.exit(2);
  }
  process.exit(0);
}
if (mode === "fail") {
  process.stderr.write("template not found: nope\n");
  process.exit(3);
}
if (mode === "bad-json") {
  process.stdout.write("creating workspace...\nnot json\n");
  process.exit(0);
}
if (mode === "slow") await new Promise((r) => setTimeout(r, 300));

const name = opt("--name");
const dir = join(opt("--root"), name);
const cwd = join(dir, "repo");
mkdirSync(cwd, { recursive: true });
process.stdout.write(JSON.stringify({
  name,
  dir,
  cwd,
  env: { WS_EXTRA: "from-workspace", BASH_DEFAULT_TIMEOUT_MS: "1" },
  unset_env: ["WS_TEST_UNSET_ME", "SKILL_DIR"],
  teardown: [process.execPath, process.argv[1], "teardown", "--log", log, "--mode", mode, "--dir", dir],
}));
