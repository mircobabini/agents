import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { getDb } from "@/lib/db";

const KEY_VERSION = 1;

type SecretRow = {
  ciphertext: string;
  iv: string;
  auth_tag: string;
  key_version: number;
  updated_at: string;
};

export type UserPluginSecret<T = unknown> = {
  value: T;
  updatedAt: string;
  keyVersion: number;
};

export type UserPluginSecretMeta = {
  configured: boolean;
  updatedAt: string | null;
};

export type SharedPluginSecretMeta = UserPluginSecretMeta & {
  connectedBy: string | null;
};

function encryptionKey(): Buffer {
  const raw = process.env.STRANGER_AGENTS_SECRET_KEY;
  if (!raw) {
    throw new Error("STRANGER_AGENTS_SECRET_KEY is required to store plugin secrets");
  }
  try {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 32) return decoded;
  } catch {}
  return createHash("sha256").update(raw).digest();
}

function encryptJson(value: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
  };
}

function decryptJson<T>(row: SecretRow): T {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(row.iv, "base64"),
  );
  decipher.setAuthTag(Buffer.from(row.auth_tag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(row.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(plaintext) as T;
}

export function getUserPluginSecret<T = unknown>(
  userId: number,
  plugin: string,
  name: string,
): UserPluginSecret<T> | null {
  const row = getDb()
    .prepare("SELECT ciphertext, iv, auth_tag, key_version, updated_at FROM user_plugin_secrets WHERE user_id = ? AND plugin = ? AND name = ?")
    .get(userId, plugin, name) as SecretRow | undefined;
  if (!row) return null;
  return {
    value: decryptJson<T>(row),
    updatedAt: row.updated_at,
    keyVersion: row.key_version,
  };
}

export function getUserPluginSecretMeta(
  userId: number,
  plugin: string,
  name: string,
): UserPluginSecretMeta {
  const row = getDb()
    .prepare("SELECT updated_at FROM user_plugin_secrets WHERE user_id = ? AND plugin = ? AND name = ?")
    .get(userId, plugin, name) as { updated_at: string } | undefined;
  return { configured: !!row, updatedAt: row?.updated_at ?? null };
}

export function setUserPluginSecret(
  userId: number,
  plugin: string,
  name: string,
  value: unknown,
): void {
  const encrypted = encryptJson(value);
  getDb()
    .prepare(`
      INSERT INTO user_plugin_secrets (user_id, plugin, name, ciphertext, iv, auth_tag, key_version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id, plugin, name) DO UPDATE SET
        ciphertext = excluded.ciphertext,
        iv = excluded.iv,
        auth_tag = excluded.auth_tag,
        key_version = excluded.key_version,
        updated_at = datetime('now')
    `)
    .run(userId, plugin, name, encrypted.ciphertext, encrypted.iv, encrypted.authTag, KEY_VERSION);
}

export function deleteUserPluginSecret(
  userId: number,
  plugin: string,
  name: string,
): boolean {
  const result = getDb()
    .prepare("DELETE FROM user_plugin_secrets WHERE user_id = ? AND plugin = ? AND name = ?")
    .run(userId, plugin, name);
  return result.changes > 0;
}

export function getSharedPluginSecret<T = unknown>(
  plugin: string,
  name: string,
): UserPluginSecret<T> | null {
  const row = getDb()
    .prepare("SELECT ciphertext, iv, auth_tag, key_version, updated_at FROM shared_plugin_secrets WHERE plugin = ? AND name = ?")
    .get(plugin, name) as SecretRow | undefined;
  if (!row) return null;
  return {
    value: decryptJson<T>(row),
    updatedAt: row.updated_at,
    keyVersion: row.key_version,
  };
}

export function getSharedPluginSecretMeta(
  plugin: string,
  name: string,
): SharedPluginSecretMeta {
  const row = getDb()
    .prepare(`
      SELECT s.updated_at, u.email AS connected_by
      FROM shared_plugin_secrets s
      LEFT JOIN users u ON u.id = s.connected_by
      WHERE s.plugin = ? AND s.name = ?
    `)
    .get(plugin, name) as { updated_at: string; connected_by: string | null } | undefined;
  return { configured: !!row, updatedAt: row?.updated_at ?? null, connectedBy: row?.connected_by ?? null };
}

export function setSharedPluginSecret(
  plugin: string,
  name: string,
  value: unknown,
  connectedByUserId: number | null = null,
): void {
  const encrypted = encryptJson(value);
  getDb()
    .prepare(`
      INSERT INTO shared_plugin_secrets (plugin, name, ciphertext, iv, auth_tag, key_version, connected_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(plugin, name) DO UPDATE SET
        ciphertext = excluded.ciphertext,
        iv = excluded.iv,
        auth_tag = excluded.auth_tag,
        key_version = excluded.key_version,
        connected_by = excluded.connected_by,
        updated_at = datetime('now')
    `)
    .run(plugin, name, encrypted.ciphertext, encrypted.iv, encrypted.authTag, KEY_VERSION, connectedByUserId);
}

export function deleteSharedPluginSecret(
  plugin: string,
  name: string,
): boolean {
  const result = getDb()
    .prepare("DELETE FROM shared_plugin_secrets WHERE plugin = ? AND name = ?")
    .run(plugin, name);
  return result.changes > 0;
}
