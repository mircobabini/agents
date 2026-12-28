// Shared plugin secrets encryption (lib/secrets.ts), shared form normalization
// (lib/plugin-secret-forms.ts), and sharedSecretPlugin proxy validation.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "shared-secrets-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
process.env.STRANGER_AGENTS_URL = "https://agents.example.com";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { getSharedPluginSecret, getSharedPluginSecretMeta, setSharedPluginSecret, deleteSharedPluginSecret } =
  await import("../lib/secrets" + ".ts");
const { normalizeSharedSecretForms, publicSharedSecretForm, resolveSharedSettings, collectSharedSettingsPatch } =
  await import("../lib/plugin-secret-forms" + ".ts");
const { sharedConnectionRedirectUri } = await import("../lib/connection-oauth" + ".ts");
const { workspaceSessionProxies } = await import("../lib/sessions/connection-proxy" + ".ts");
const { getDb } = await import("../lib/db" + ".ts");

after(() => { rmSync(dataDir, { recursive: true, force: true }); });

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'admin')").run(1, "admin@acme.test", "Admin");

beforeEach(() => {
  db.prepare("DELETE FROM shared_plugin_secrets").run();
});

test("shared secrets encrypt with AES-256-GCM, track connectedBy, update in place, and delete cleanly", () => {
  assert.deepEqual(getSharedPluginSecretMeta("demo", "credentials"), { configured: false, updatedAt: null, connectedBy: null });
  setSharedPluginSecret("demo", "credentials", { refreshToken: "top-secret-token" }, 1);
  const row = db.prepare("SELECT ciphertext, iv, auth_tag, connected_by FROM shared_plugin_secrets WHERE plugin = 'demo'").get() as {
    ciphertext: string; iv: string; auth_tag: string; connected_by: number;
  };
  assert.equal(row.connected_by, 1);
  assert.equal(JSON.stringify(row).includes("top-secret-token"), false);
  const key = Buffer.from(process.env.STRANGER_AGENTS_SECRET_KEY!, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(row.iv, "base64"));
  decipher.setAuthTag(Buffer.from(row.auth_tag, "base64"));
  const decrypted = JSON.parse(Buffer.concat([decipher.update(Buffer.from(row.ciphertext, "base64")), decipher.final()]).toString("utf8"));
  assert.deepEqual(decrypted, { refreshToken: "top-secret-token" });

  assert.deepEqual(getSharedPluginSecret("demo", "credentials")?.value, { refreshToken: "top-secret-token" });
  const meta = getSharedPluginSecretMeta("demo", "credentials");
  assert.equal(meta.configured, true);
  assert.equal(meta.connectedBy, "admin@acme.test");
  assert.equal(deleteSharedPluginSecret("demo", "credentials"), true);
  assert.equal(deleteSharedPluginSecret("demo", "credentials"), false);
  assert.equal(getSharedPluginSecret("demo", "credentials"), null);
});

test("normalizeSharedSecretForms, publicSharedSecretForm, redirectUri, and proxy validation", (t) => {
  t.mock.method(console, "warn", () => {});
  const forms = normalizeSharedSecretForms([
    {
      plugin: "video-pub",
      proxyId: "video-pub",
      label: "Video Pub",
      fields: [],
      connect: { label: "Connect", authorizeUrl: () => "https://x", exchange: async () => ({}) },
      summary: (v: Record<string, string>) => `Channel ${v.ch}`,
      extra: "dropped",
    },
    { plugin: "video-pub", label: "Duplicate", fields: [{ key: "k", label: "K" }] },
    { plugin: "../bad", label: "Bad", fields: [{ key: "k", label: "K" }] },
  ]);
  assert.equal(forms.length, 1);
  assert.equal("extra" in forms[0], false);
  const pub = publicSharedSecretForm(forms[0]);
  assert.equal(pub.connectLabel, "Connect");
  assert.equal(pub.sessionEnv, "AGENTS_VIDEO_PUB_API");
  assert.equal("summary" in pub, false);
  assert.equal(sharedConnectionRedirectUri("youtube"), "https://agents.example.com/api/manage/shared-secrets/youtube/callback");

  const proxies = workspaceSessionProxies([
    { id: "ok-shared", label: "OK", sharedSecretPlugin: "video-pub", upstream: "https://api.acme.test", headers: () => ({}), check: () => null },
    { id: "both-bad", label: "Both", userSecretPlugin: "a", sharedSecretPlugin: "b", upstream: "https://api.acme.test", headers: () => ({}), check: () => null },
  ]);
  assert.deepEqual(proxies.map((p) => p.id), ["ok-shared"]);
});

test("shared secret settings normalization, resolution, and patch validation", (t) => {
  t.mock.method(console, "warn", () => {});
  const forms = normalizeSharedSecretForms([
    {
      plugin: "kit",
      proxyId: "kit",
      label: "Kit",
      fields: [{ key: "apiKey", label: "API Key" }],
      settings: [
        { key: "allowFullEdits", label: "Allow full edits", type: "toggle", defaultValue: "false" },
        {
          key: "mode",
          label: "Mode",
          type: "select",
          defaultValue: "drafts",
          options: [{ value: "drafts", label: "Drafts" }, { value: "edits", label: "Edits" }],
        },
        { key: "bad key!", label: "Invalid key", type: "toggle", defaultValue: "false" },
        { key: "badDefault", label: "Bad toggle", type: "toggle", defaultValue: "yes" },
        { key: "badSelect", label: "Bad select", type: "select", defaultValue: "missing", options: [{ value: "a", label: "A" }] },
        { key: "allowFullEdits", label: "Duplicate", type: "toggle", defaultValue: "true" },
      ],
    },
  ]);
  assert.equal(forms.length, 1);
  assert.deepEqual(forms[0].settings?.map((s) => s.key), ["allowFullEdits", "mode"]);

  assert.deepEqual(resolveSharedSettings(forms[0], undefined), { allowFullEdits: "false", mode: "drafts" });
  assert.deepEqual(resolveSharedSettings(forms[0], { allowFullEdits: "true", mode: "stale", extra: "x" }), { allowFullEdits: "true", mode: "drafts" });

  assert.deepEqual(collectSharedSettingsPatch(forms[0], { allowFullEdits: "true" }), { values: { allowFullEdits: "true" } });
  assert.ok("error" in collectSharedSettingsPatch(forms[0], { allowFullEdits: true }));
  assert.ok("error" in collectSharedSettingsPatch(forms[0], { unknownKey: "true" }));
  assert.ok("error" in collectSharedSettingsPatch(forms[0], {}));
  assert.ok("error" in collectSharedSettingsPatch(forms[0], null));
});
