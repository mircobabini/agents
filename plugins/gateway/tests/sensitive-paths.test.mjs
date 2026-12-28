import test from "node:test";
import assert from "node:assert/strict";
import { isBlockedSensitivePath } from "../src/runtime/tools.js";

test("sensitive paths blocked", () => {
  for (const p of [
    "/home/x/.env",
    "/home/x/project/.env.local",
    "/home/x/id_rsa.key",
    "/home/x/.ssh/id_ed25519",
    "/home/x/.ssh/config",
    "/home/x/.aws/credentials",
    "/home/x/.gnupg/pubring.kbx",
    "/home/x/.kube/config",
    "/home/x/.docker/config.json",
    "/home/x/.config/gcloud/credentials.db",
    "/home/x/.config/gws-accounts/ss/oauth2.json",
    "/home/x/.netrc",
    "/home/x/.npmrc",
    "/home/x/.git-credentials",
    "/home/x/.pgpass",
    "/home/x/.config/gh/hosts.yml",
    "/home/x/.claude/.credentials.json",
    "/home/x/.codex/auth.json",
    "/home/x/.pi/agent/AGENTS.md",
    "/home/botley/people/index.json".replace("index.json", "alex.md"),
    "/home/botley/journals/2026-10-19.md",
  ]) {
    assert.equal(isBlockedSensitivePath(p), true, p);
  }
});

test("ordinary paths still readable", () => {
  for (const p of [
    "/home/botley/repos/acme/agents/lib/auth.ts",
    "/home/botley/notes/something.md",
    "/home/botley/people/index.json",
    "/var/www/vhosts/site/wp-config-check.txt",
  ]) {
    assert.equal(isBlockedSensitivePath(p), false, p);
  }
});
