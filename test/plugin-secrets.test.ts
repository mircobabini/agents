// Encrypted per-user plugin secrets (lib/secrets.ts) and the gateway's read-only bridge to them.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as SecretsModule from "../lib/secrets";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "plugin-secrets-"));
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { getUserPluginSecret, getUserPluginSecretMeta, setUserPluginSecret, deleteUserPluginSecret }: typeof SecretsModule =
  await import("../lib/secrets" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const { getUserPluginSecretByEmail } = await import("../plugins/gateway/src/runtime/user-plugin-secrets.js");

const RAW_KEY = randomBytes(32);
const savedKey = process.env.STRANGER_AGENTS_SECRET_KEY;
const savedWebDbPath = process.env.STRANGER_AGENTS_WEB_DB_PATH;
process.env.STRANGER_AGENTS_WEB_DB_PATH = join(dataDir, "agents.db");

after(() => {
  if (savedKey === undefined) delete process.env.STRANGER_AGENTS_SECRET_KEY;
  else process.env.STRANGER_AGENTS_SECRET_KEY = savedKey;
  if (savedWebDbPath === undefined) delete process.env.STRANGER_AGENTS_WEB_DB_PATH;
  else process.env.STRANGER_AGENTS_WEB_DB_PATH = savedWebDbPath;
  rmSync(dataDir, { recursive: true, force: true });
});

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)").run(1, "owner@example.com", "Owner", "member");
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)").run(2, "botley@example.com", "Botley", "member");

beforeEach(() => {
  process.env.STRANGER_AGENTS_SECRET_KEY = RAW_KEY.toString("base64");
  db.prepare("DELETE FROM user_plugin_secrets").run();
});

type Row = { ciphertext: string; iv: string; auth_tag: string; key_version: number };
const rawRow = (userId: number, plugin: string, name: string) =>
  db
    .prepare("SELECT ciphertext, iv, auth_tag, key_version FROM user_plugin_secrets WHERE user_id = ? AND plugin = ? AND name = ?")
    .get(userId, plugin, name) as Row | undefined;
const decryptWith = (key: Buffer, row: Row) => {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(row.iv, "base64"));
  decipher.setAuthTag(Buffer.from(row.auth_tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(row.ciphertext, "base64")), decipher.final()]);
  return JSON.parse(plain.toString("utf8"));
};

test("a saved secret round-trips with its JSON shape, unicode, and key version", () => {
  const value = { apiKey: "acme-key-123", token: "tök€n ✓", scopes: ["read", "write"], nested: { n: 7, ok: true } };
  setUserPluginSecret(1, "acme-tracker", "credentials", value);
  const got = getUserPluginSecret<typeof value>(1, "acme-tracker", "credentials");
  assert.ok(got);
  assert.deepEqual(got.value, value);
  assert.equal(got.keyVersion, 1);
  assert.match(got.updatedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("the stored row holds no plaintext and uses a 12-byte IV and 16-byte GCM tag", () => {
  setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: "plaintext-marker" });
  const row = rawRow(1, "acme-tracker", "credentials")!;
  assert.equal(JSON.stringify(row).includes("plaintext-marker"), false);
  assert.equal(Buffer.from(row.ciphertext, "base64").toString("utf8").includes("plaintext-marker"), false);
  assert.equal(Buffer.from(row.iv, "base64").length, 12);
  assert.equal(Buffer.from(row.auth_tag, "base64").length, 16);
  assert.equal(row.key_version, 1);
});

test("saving the same value twice uses a fresh IV each time", () => {
  setUserPluginSecret(1, "acme-tracker", "a", { apiKey: "same" });
  setUserPluginSecret(1, "acme-tracker", "b", { apiKey: "same" });
  const a = rawRow(1, "acme-tracker", "a")!;
  const b = rawRow(1, "acme-tracker", "b")!;
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ciphertext, b.ciphertext);
});

test("a base64 key that decodes to 32 bytes is used directly as the AES key", () => {
  setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: "direct" });
  assert.deepEqual(decryptWith(RAW_KEY, rawRow(1, "acme-tracker", "credentials")!), { apiKey: "direct" });
});

test("any other key string is hashed with SHA-256, including base64 of the wrong length", () => {
  for (const passphrase of ["correct horse battery staple", randomBytes(16).toString("base64")]) {
    process.env.STRANGER_AGENTS_SECRET_KEY = passphrase;
    setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: passphrase });
    const derived = createHash("sha256").update(passphrase).digest();
    assert.deepEqual(decryptWith(derived, rawRow(1, "acme-tracker", "credentials")!), { apiKey: passphrase });
    assert.deepEqual(getUserPluginSecret(1, "acme-tracker", "credentials")?.value, { apiKey: passphrase });
  }
});

test("without STRANGER_AGENTS_SECRET_KEY, saving throws and writes nothing, and reading an existing row throws", () => {
  setUserPluginSecret(1, "acme-tracker", "existing", { apiKey: "x" });
  delete process.env.STRANGER_AGENTS_SECRET_KEY;
  assert.throws(() => setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: "x" }), /STRANGER_AGENTS_SECRET_KEY/);
  assert.equal(rawRow(1, "acme-tracker", "credentials"), undefined);
  assert.throws(() => getUserPluginSecret(1, "acme-tracker", "existing"), /STRANGER_AGENTS_SECRET_KEY/);
});

test("reading with a different key throws instead of returning garbage", () => {
  setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: "x" });
  process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
  assert.throws(() => getUserPluginSecret(1, "acme-tracker", "credentials"));
});

test("a tampered ciphertext, IV, or auth tag fails GCM authentication", () => {
  const flip = (b64: string) => {
    const buf = Buffer.from(b64, "base64");
    buf[0] ^= 0x01;
    return buf.toString("base64");
  };
  for (const column of ["ciphertext", "iv", "auth_tag"] as const) {
    setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: "x" });
    const row = rawRow(1, "acme-tracker", "credentials")!;
    db.prepare(`UPDATE user_plugin_secrets SET ${column} = ? WHERE user_id = 1`).run(flip(row[column]));
    assert.throws(() => getUserPluginSecret(1, "acme-tracker", "credentials"), Error, column);
  }
});

test("secrets are scoped by user, plugin, and name", () => {
  setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: "owner" });
  assert.equal(getUserPluginSecret(2, "acme-tracker", "credentials"), null);
  assert.equal(getUserPluginSecret(1, "other-plugin", "credentials"), null);
  assert.equal(getUserPluginSecret(1, "acme-tracker", "other"), null);
  assert.deepEqual(getUserPluginSecretMeta(2, "acme-tracker", "credentials"), { configured: false, updatedAt: null });
  const meta = getUserPluginSecretMeta(1, "acme-tracker", "credentials");
  assert.equal(meta.configured, true);
  assert.equal(typeof meta.updatedAt, "string");
});

test("saving again replaces the value in place", () => {
  setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: "old" });
  setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: "new" });
  assert.deepEqual(getUserPluginSecret(1, "acme-tracker", "credentials")?.value, { apiKey: "new" });
  const count = db.prepare("SELECT COUNT(*) AS n FROM user_plugin_secrets WHERE user_id = 1").get() as { n: number };
  assert.equal(count.n, 1);
});

test("delete removes only the named secret and reports whether anything was removed", () => {
  setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: "owner" });
  setUserPluginSecret(2, "acme-tracker", "credentials", { apiKey: "botley" });
  assert.equal(deleteUserPluginSecret(1, "acme-tracker", "credentials"), true);
  assert.equal(deleteUserPluginSecret(1, "acme-tracker", "credentials"), false);
  assert.equal(getUserPluginSecret(1, "acme-tracker", "credentials"), null);
  assert.deepEqual(getUserPluginSecret(2, "acme-tracker", "credentials")?.value, { apiKey: "botley" });
});

test("the gateway bridge decrypts what the web app wrote, for both key forms", () => {
  setUserPluginSecret(1, "acme-tracker", "credentials", { apiKey: "from-web" });
  assert.deepEqual(getUserPluginSecretByEmail("Owner@Example.com", "acme-tracker", "credentials")?.value, {
    apiKey: "from-web",
  });
  process.env.STRANGER_AGENTS_SECRET_KEY = "a shared passphrase";
  setUserPluginSecret(2, "acme-tracker", "credentials", { apiKey: "passphrase" });
  assert.deepEqual(getUserPluginSecretByEmail("botley@example.com", "acme-tracker", "credentials")?.value, {
    apiKey: "passphrase",
  });
});
