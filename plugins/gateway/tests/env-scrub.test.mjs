import { test } from "node:test";
import assert from "node:assert/strict";
import { scrubToolEnv } from "../src/runtime/env-scrub.js";

test("secret-looking env names are stripped", () => {
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/botley",
    SLACK_BOT_TOKEN: "xoxb-real",
    STRANGER_AGENTS_JWT_SECRET: "s3cr3t",
    GH_PAT_BOTLEY: "ghp_real",
    AWS_SECRET_ACCESS_KEY: "akreal",
    AUTOMEM_API_KEY: "amreal",
    DATABASE_URL: "postgres://u:p@host/db",
    ACME_SITE_APP_PASS: "app-pass",
    NODE_PATH: "/opt/lib",
    STRANGER_AGENTS_WEB_DB_PATH: "/data/x.db",
  };
  const out = scrubToolEnv(env, new Set());
  assert.equal(out.PATH, "/usr/bin");
  assert.equal(out.HOME, "/home/botley");
  assert.equal(out.SLACK_BOT_TOKEN, undefined);
  assert.equal(out.STRANGER_AGENTS_JWT_SECRET, undefined);
  assert.equal(out.GH_PAT_BOTLEY, undefined);
  assert.equal(out.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(out.AUTOMEM_API_KEY, undefined);
  assert.equal(out.DATABASE_URL, undefined);
  assert.equal(out.ACME_SITE_APP_PASS, undefined);
  assert.equal(out.NODE_PATH, "/opt/lib");
  assert.equal(out.STRANGER_AGENTS_WEB_DB_PATH, "/data/x.db");
});

test("inline-credential URLs are stripped by value even with a bland name", () => {
  const out = scrubToolEnv({
    SERVICE_ENDPOINT: "redis://admin:hunter2@redis.internal:6379",
    FALKOR_URL: "redis://:hunter2@redis.internal:6379",
    UPSTASH_REDIS_TLS_URL: "rediss://:hunter2@redis.internal:6379",
  }, new Set());
  assert.equal(out.SERVICE_ENDPOINT, undefined);
  assert.equal(out.FALKOR_URL, undefined);
  assert.equal(out.UPSTASH_REDIS_TLS_URL, undefined);
});

test("keep list preserves exact names", () => {
  const env = { GATEWAY_GITHUB_TOKEN: "ghp_real", PATH: "/bin" };
  const out = scrubToolEnv(env, new Set(["GATEWAY_GITHUB_TOKEN"]));
  assert.equal(out.GATEWAY_GITHUB_TOKEN, "ghp_real");
  assert.equal(out.PATH, "/bin");
});

test("benign names are kept", () => {
  const env = { STRANGER_AGENTS_GATEWAY_READ_ROOTS: "/home/x", SHELL: "/bin/bash" };
  const out = scrubToolEnv(env, new Set());
  assert.equal(out.STRANGER_AGENTS_GATEWAY_READ_ROOTS, "/home/x");
  assert.equal(out.SHELL, "/bin/bash");
});
