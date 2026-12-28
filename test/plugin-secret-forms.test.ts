import assert from "node:assert/strict";
import test from "node:test";
import { collectUserSecretValues, normalizeUserSecretForms } from "../lib/plugin-secret-forms.ts";

const singleKey = { plugin: "example-tracker", label: "Example tracker", fields: [{ key: "apiKey", label: "API key" }] };
const keyAndToken = {
  plugin: "example-board",
  label: "Example board credentials",
  helpUrl: "https://example.test/keys",
  fields: [{ key: "apiKey", label: "API key" }, { key: "token", label: "Token" }],
};

test("registered forms pass through with only the known properties", () => {
  const forms = normalizeUserSecretForms([{ ...keyAndToken, extra: "dropped" }, singleKey]);
  assert.deepEqual(forms.map((f) => f.plugin), ["example-board", "example-tracker"]);
  assert.equal("extra" in forms[0], false);
  assert.equal(forms[0].helpUrl, "https://example.test/keys");
  const [unsafe] = normalizeUserSecretForms([{ ...singleKey, helpUrl: "javascript:alert(1)" }]);
  assert.equal(unsafe.helpUrl, undefined);
});

test("malformed forms are dropped and the first registration per plugin wins", (t) => {
  t.mock.method(console, "warn", () => {});
  const forms = normalizeUserSecretForms([
    singleKey,
    { ...singleKey, label: "Duplicate" },
    { ...singleKey, plugin: "../escape" },
    { ...singleKey, plugin: "no-fields", fields: [] },
    { ...singleKey, plugin: "bad-key", fields: [{ key: "__proto__", label: "x" }] },
    { ...singleKey, plugin: "dup-key", fields: [{ key: "a", label: "A" }, { key: "a", label: "B" }] },
    { plugin: "no-label", fields: singleKey.fields },
    null,
  ]);
  assert.deepEqual(forms, [singleKey]);
  assert.deepEqual(normalizeUserSecretForms(undefined), []);
});

test("only declared fields are stored, trimmed", () => {
  assert.deepEqual(
    collectUserSecretValues(keyAndToken, { apiKey: " key ", token: "tok", role: "admin" }),
    { values: { apiKey: "key", token: "tok" } },
  );
  assert.deepEqual(collectUserSecretValues(singleKey, { apiKey: "key" }), { values: { apiKey: "key" } });
});

test("every declared field is required", () => {
  assert.deepEqual(collectUserSecretValues(keyAndToken, { apiKey: "key", token: "  " }), { error: "Token is required" });
  assert.deepEqual(collectUserSecretValues(keyAndToken, null), { error: "API key and Token are required" });
  assert.deepEqual(collectUserSecretValues(singleKey, { apiKey: 42 }), { error: "API key is required" });
});
