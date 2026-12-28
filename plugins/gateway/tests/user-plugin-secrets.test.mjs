import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { getUserPluginSecretByEmail, getRequesterPluginSecret } from "../src/runtime/user-plugin-secrets.js";

const KEY = randomBytes(32);
let dir;
const savedEnv = {};

// Same shape lib/secrets.ts writes: AES-256-GCM, base64 columns, key_version 1.
function encrypt(value, key = KEY) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return { ciphertext: ciphertext.toString("base64"), iv: iv.toString("base64"), auth_tag: cipher.getAuthTag().toString("base64") };
}

before(() => {
  for (const name of ["STRANGER_AGENTS_SECRET_KEY", "STRANGER_AGENTS_WEB_DB_PATH", "STRANGER_AGENTS_WEB_DATA_DIR"]) {
    savedEnv[name] = process.env[name];
  }
  dir = mkdtempSync(join(tmpdir(), "user-plugin-secrets-"));
  const db = new Database(join(dir, "agents.db"));
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
    CREATE TABLE user_plugin_secrets (
      user_id INTEGER, plugin TEXT, name TEXT, ciphertext TEXT, iv TEXT, auth_tag TEXT,
      key_version INTEGER, updated_at TEXT, PRIMARY KEY (user_id, plugin, name)
    );
  `);
  db.prepare(
    "INSERT INTO users (id, email) VALUES (1, 'Alex@Example.test'), (2, 'sam@example.test'), (3, 'Casey@Example.test'), (4, 'casey@example.test')",
  ).run();
  const insert = db.prepare(`INSERT INTO user_plugin_secrets VALUES (?, ?, ?, ?, ?, ?, ?, '2026-01-01 00:00:00')`);
  const a = encrypt({ apiKey: "alex-key" });
  insert.run(1, "example-tracker", "credentials", a.ciphertext, a.iv, a.auth_tag, 1);
  const b = encrypt({ apiKey: "sam-key" });
  insert.run(2, "example-tracker", "credentials", b.ciphertext, b.iv, b.auth_tag, 2);
  const c = encrypt({ apiKey: "casey-upper-key" });
  insert.run(3, "example-tracker", "credentials", c.ciphertext, c.iv, c.auth_tag, 1);
  const d = encrypt({ apiKey: "casey-lower-key" });
  insert.run(4, "example-tracker", "credentials", d.ciphertext, d.iv, d.auth_tag, 1);
  db.close();
  process.env.STRANGER_AGENTS_SECRET_KEY = KEY.toString("base64");
  delete process.env.STRANGER_AGENTS_WEB_DB_PATH;
  process.env.STRANGER_AGENTS_WEB_DATA_DIR = dir;
});

after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

test("decrypts the secret for a user matched case-insensitively by email", () => {
  const secret = getUserPluginSecretByEmail("  alex@EXAMPLE.test ", "example-tracker", "credentials");
  assert.deepEqual(secret, { value: { apiKey: "alex-key" }, updatedAt: "2026-01-01 00:00:00" });
});

test("returns null for unknown users, plugins, names, and blank input", () => {
  assert.equal(getUserPluginSecretByEmail("nobody@example.test", "example-tracker", "credentials"), null);
  assert.equal(getUserPluginSecretByEmail("alex@example.test", "other-plugin", "credentials"), null);
  assert.equal(getUserPluginSecretByEmail("alex@example.test", "example-tracker", "other"), null);
  assert.equal(getUserPluginSecretByEmail("", "example-tracker", "credentials"), null);
  assert.equal(getUserPluginSecretByEmail("alex@example.test", "", "credentials"), null);
});

test("rejects rows written with an unknown key version", () => {
  assert.throws(() => getUserPluginSecretByEmail("sam@example.test", "example-tracker", "credentials"), /key version 2/);
});

test("a missing web database means no secret, not an error", () => {
  process.env.STRANGER_AGENTS_WEB_DB_PATH = join(dir, "missing.db");
  try {
    assert.equal(getUserPluginSecretByEmail("alex@example.test", "example-tracker", "credentials"), null);
  } finally {
    delete process.env.STRANGER_AGENTS_WEB_DB_PATH;
  }
});

test("a wrong encryption key fails loudly instead of returning garbage", () => {
  process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
  try {
    assert.throws(() => getUserPluginSecretByEmail("alex@example.test", "example-tracker", "credentials"));
  } finally {
    process.env.STRANGER_AGENTS_SECRET_KEY = KEY.toString("base64");
  }
});

test("fails closed when case-variant accounts share an email", () => {
  for (const email of ["casey@example.test", "Casey@Example.test", "CASEY@EXAMPLE.TEST"]) {
    assert.equal(getUserPluginSecretByEmail(email, "example-tracker", "credentials"), null);
  }
});

test("a database without the web app tables means no secret, not an error", () => {
  const otherPath = join(dir, "other.db");
  const other = new Database(otherPath);
  other.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
  other.close();
  process.env.STRANGER_AGENTS_WEB_DB_PATH = otherPath;
  try {
    assert.equal(getUserPluginSecretByEmail("alex@example.test", "example-tracker", "credentials"), null);
  } finally {
    delete process.env.STRANGER_AGENTS_WEB_DB_PATH;
  }
});

test("getRequesterPluginSecret reads the turn's verified email only", () => {
  assert.deepEqual(
    getRequesterPluginSecret({ userEmail: "alex@example.test" }, "example-tracker", "credentials")?.value,
    { apiKey: "alex-key" },
  );
  assert.equal(getRequesterPluginSecret({ userEmail: null }, "example-tracker", "credentials"), null);
  assert.equal(getRequesterPluginSecret({ email: "alex@example.test" }, "example-tracker", "credentials"), null);
  assert.equal(getRequesterPluginSecret(undefined, "example-tracker", "credentials"), null);
});
