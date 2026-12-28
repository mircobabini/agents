import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { scrubToolEnv } from "../lib/tool-env.ts";

describe("scrubToolEnv", () => {
  it("strips secret-looking names", () => {
    const out = scrubToolEnv({
      SLACK_BOT_TOKEN: "xoxb-real",
      STRANGER_AGENTS_JWT_SECRET: "s3cr3t",
      GH_PAT_BOTLEY: "ghp_real",
      DATABASE_URL: "postgres://u:p@host/db",
      ACME_SITE_APP_PASS: "app-pass",
    });
    assert.equal(out.SLACK_BOT_TOKEN, undefined);
    assert.equal(out.STRANGER_AGENTS_JWT_SECRET, undefined);
    assert.equal(out.GH_PAT_BOTLEY, undefined);
    assert.equal(out.DATABASE_URL, undefined);
    assert.equal(out.ACME_SITE_APP_PASS, undefined);
  });

  it("keeps benign names including *_PATH", () => {
    const out = scrubToolEnv({
      PATH: "/usr/bin",
      NODE_PATH: "/opt/lib",
      STRANGER_AGENTS_WEB_DB_PATH: "/data/x.db",
    });
    assert.equal(out.PATH, "/usr/bin");
    assert.equal(out.NODE_PATH, "/opt/lib");
    assert.equal(out.STRANGER_AGENTS_WEB_DB_PATH, "/data/x.db");
  });

  it("strips inline-credential URLs by value", () => {
    const out = scrubToolEnv({ FALKOR_URL: "redis://:hunter2@redis.internal:6379" });
    assert.equal(out.FALKOR_URL, undefined);
  });
});
