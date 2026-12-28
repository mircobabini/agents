// Personal Claude logins (lib/claude-account.ts): token storage and `claude setup-token` screen parsing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as AccountModule from "../lib/claude-account";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "claude-account-"));
process.env.DATA_DIR = dataDir;
const savedKey = process.env.STRANGER_AGENTS_SECRET_KEY;
process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
register("../scripts/test-ts-loader.mjs", import.meta.url);

const account: typeof AccountModule = await import("../lib/claude-account" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");

after(() => {
  if (savedKey === undefined) delete process.env.STRANGER_AGENTS_SECRET_KEY;
  else process.env.STRANGER_AGENTS_SECRET_KEY = savedKey;
  rmSync(dataDir, { recursive: true, force: true });
});

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)").run(1, "botley@example.com", "Botley", "member");
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)").run(2, "acme@example.com", "Acme", "member");

const TOKEN = `sk-ant-oat01-${"a1B2_c3-".repeat(12)}`;
const AUTH_URL = "https://claude.com/cai/oauth/authorize?code=true&client_id=abc&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=xyz";

test("token shape check", () => {
  assert.equal(account.isClaudeOAuthToken(TOKEN), true);
  assert.equal(account.isClaudeOAuthToken("sk-ant-api03-whatever-whatever-whatever"), false);
  assert.equal(account.isClaudeOAuthToken(`${TOKEN} extra`), false);
  assert.equal(account.isClaudeOAuthToken(undefined), false);
});

test("save, read, and disconnect are per user", () => {
  assert.deepEqual(account.claudeAccountStatus(1), { connected: false, updatedAt: null });
  const saved = account.saveClaudeAccountToken(1, `  ${TOKEN}\n`);
  assert.equal(saved.connected, true);
  assert.equal(account.claudeAccountToken(1), TOKEN);
  assert.equal(account.claudeAccountToken(2), null);
  account.disconnectClaudeAccount(1);
  assert.equal(account.claudeAccountToken(1), null);
});

test("saving rejects anything that isn't a setup token", () => {
  assert.throws(() => account.saveClaudeAccountToken(1, "sk-ant-api03-not-an-oauth-token-at-all"), /Claude token/);
  assert.equal(account.claudeAccountToken(1), null);
});

test("an undecryptable token reads as not connected", () => {
  account.saveClaudeAccountToken(2, TOKEN);
  process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
  assert.equal(account.claudeAccountToken(2), null);
  assert.deepEqual(account.claudeAccountStatus(2), { connected: false, updatedAt: null }, "Settings offers to reconnect");
});

test("setup-token URL comes from the OSC 8 link when present", () => {
  const raw = `\x1b[2JWelcome\r\nBrowser didn't open? Use the url below\r\n\x1b]8;id=k1;${AUTH_URL}\x07https://claude.com/cai/oauth/auth\x1b]8;;\x07\r\nPaste code here`;
  assert.equal(account.setupTokenUrl(raw), AUTH_URL);
});

test("setup-token URL falls back to plain text, and ignores other hosts", () => {
  assert.equal(account.setupTokenUrl(`Use this:\r\n\x1b[1m${AUTH_URL}\x1b[0m\r\n`), AUTH_URL);
  assert.equal(account.setupTokenUrl("https://evil.example.com/oauth/authorize?x=1"), null);
  assert.equal(account.setupTokenUrl("nothing yet"), null);
});

test("token and error parsing after the code is pasted", () => {
  assert.equal(account.setupTokenResult(`\x1b[32m✓ Long-lived token created:\x1b[0m\r\n${TOKEN}\r\n`), TOKEN);
  assert.equal(account.setupTokenResult("still waiting"), null);
  assert.match(account.setupTokenError("OAuth error: invalid_grant\r\n") ?? "", /invalid_grant/);
  assert.equal(account.setupTokenError("No errors so far, see https://example.com/error-codes\r\n"), null);
  assert.match(account.setupTokenError("Error: request failed with status 400\r\n") ?? "", /status 400/);
});
