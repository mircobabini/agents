import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The module reads GATEWAY_GITHUB_ENV_FILE at import time, so point it at a
// dotenv fixture before loading.
const dir = mkdtempSync(join(tmpdir(), "gh-token-"));
const envFile = join(dir, ".env");
writeFileSync(envFile, "GATEWAY_GITHUB_TOKEN=file-token\n");
process.env.GATEWAY_GITHUB_ENV_FILE = envFile;
delete process.env.GATEWAY_GITHUB_TOKEN;
delete process.env.GATEWAY_GITHUB_TOKEN_ENV;
const { loadGithubToken } = await import("../src/runtime/github-tools.js");

test("loadGithubToken prefers the process env, then the dotenv file", () => {
  assert.equal(loadGithubToken(), "file-token");
  process.env.GATEWAY_GITHUB_TOKEN = "env-token";
  assert.equal(loadGithubToken(), "env-token");
  delete process.env.GATEWAY_GITHUB_TOKEN;
});

test("GATEWAY_GITHUB_TOKEN_ENV reads only the named variable, with no dotenv fallback", () => {
  process.env.GATEWAY_GITHUB_TOKEN_ENV = "BOTLEY_GITHUB_TOKEN";
  process.env.GATEWAY_GITHUB_TOKEN = "env-token";
  assert.equal(loadGithubToken(), null, "the default token and the file are both ignored");
  process.env.BOTLEY_GITHUB_TOKEN = "botley-token";
  assert.equal(loadGithubToken(), "botley-token");
  delete process.env.BOTLEY_GITHUB_TOKEN;
  delete process.env.GATEWAY_GITHUB_TOKEN;
  delete process.env.GATEWAY_GITHUB_TOKEN_ENV;
});
