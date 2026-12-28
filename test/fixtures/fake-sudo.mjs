#!/usr/bin/env node
// sudo stand-in for tests: checks the `-n -u <user> <helper> …` shape, logs it, runs the helper as this user.
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
if (process.env.FAKE_SUDO_LOG) appendFileSync(process.env.FAKE_SUDO_LOG, `${JSON.stringify(args)}\n`);
if (args[0] !== "-n" || args[1] !== "-u" || !args[2] || !args[3]?.startsWith("/")) {
  process.stderr.write("sudo: a password is required\n");
  process.exit(1);
}
const r = spawnSync(process.execPath, [args[3], ...args.slice(4)], { stdio: "inherit" });
process.exit(r.status ?? 1);
