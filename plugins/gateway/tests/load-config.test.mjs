import test, { after, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getDeploymentConfigPath, getDeploymentOverlayPath, loadDeploymentConfig } from "../src/config/load-config.js";

const root = mkdtempSync(join(tmpdir(), "load-config-"));
const savedEnv = { ...process.env };
after(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  process.env.STRANGER_AGENTS_GATEWAY_CONFIG_DIR = root;
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

let count = 0;
function deployment(base, overlay) {
  const id = `acme-${count += 1}`;
  mkdirSync(join(root, id));
  if (base !== undefined) writeFileSync(join(root, id, "deployment.yaml"), base);
  if (overlay !== undefined) writeFileSync(join(root, id, "deployment.local.yaml"), overlay);
  return id;
}

test("config paths follow STRANGER_AGENTS_GATEWAY_CONFIG_DIR", () => {
  assert.equal(getDeploymentConfigPath("acme"), join(root, "acme", "deployment.yaml"));
  assert.equal(getDeploymentOverlayPath("acme"), join(root, "acme", "deployment.local.yaml"));
});

test("loadDeploymentConfig throws when the deployment has no base config", () => {
  const id = deployment(undefined, "people: {}\n");
  assert.throws(() => loadDeploymentConfig(id), /Deployment config not found/);
});

test("loadDeploymentConfig rejects a base config that is empty or not a mapping", () => {
  assert.throws(() => loadDeploymentConfig(deployment("")), /Invalid deployment config/);
  assert.throws(() => loadDeploymentConfig(deployment("just a string\n")), /Invalid deployment config/);
});

test("loadDeploymentConfig surfaces YAML syntax errors instead of loading partial config", () => {
  assert.throws(() => loadDeploymentConfig(deployment("deployment: [unclosed\n")));
});

test("without an overlay the base loads alone and __meta records no overlay", () => {
  const id = deployment("deployment:\n  id: acme\n  name: Acme Gateway\n");
  const config = loadDeploymentConfig(id);
  assert.deepEqual(config.deployment, { id: "acme", name: "Acme Gateway" });
  assert.deepEqual(config.__meta, {
    deploymentId: id,
    configPath: join(root, id, "deployment.yaml"),
    overlayPath: null,
  });
});

test("overlay deep-merges mappings, replaces lists and scalars, and is recorded in __meta", () => {
  const base = [
    "deployment:",
    "  id: acme",
    "  name: Base Name",
    "acl:",
    "  tiers:",
    "    member: { tools: [search] }",
    "platforms:",
    "  slack:",
    "    enabled: false",
    "    workspaces: [{ id: T_BASE }]",
    "",
  ].join("\n");
  const overlay = [
    "deployment:",
    "  name: Botley",
    "acl:",
    "  workspaces:",
    "    T_TEST_001: { default_tier: member }",
    "platforms:",
    "  slack:",
    "    enabled: true",
    "    workspaces: [{ id: T_TEST_001 }, { id: T_TEST_002 }]",
    "people:",
    "  pat: { email: pat@example.com }",
    "",
  ].join("\n");
  const id = deployment(base, overlay);
  const config = loadDeploymentConfig(id);

  assert.deepEqual(config.deployment, { id: "acme", name: "Botley" });
  assert.deepEqual(config.acl.tiers, { member: { tools: ["search"] } });
  assert.deepEqual(config.acl.workspaces, { T_TEST_001: { default_tier: "member" } });
  assert.equal(config.platforms.slack.enabled, true);
  assert.deepEqual(config.platforms.slack.workspaces, [{ id: "T_TEST_001" }, { id: "T_TEST_002" }]);
  assert.deepEqual(config.people, { pat: { email: "pat@example.com" } });
  assert.equal(config.__meta.overlayPath, join(root, id, "deployment.local.yaml"));
});

test("an overlay can clear a base value with an explicit null", () => {
  const id = deployment("skills:\n  dir: ./skills\n  cache_dir: ./cache\n", "skills:\n  cache_dir: null\n");
  assert.deepEqual(loadDeploymentConfig(id).skills, { dir: "./skills", cache_dir: null });
});

test("an empty overlay file is ignored", () => {
  const id = deployment("deployment:\n  id: acme\n", "# nothing here yet\n");
  const config = loadDeploymentConfig(id);
  assert.deepEqual(config.deployment, { id: "acme" });
  assert.equal(config.__meta.overlayPath, null);
});

test("${VAR} and ${VAR:-default} expand from the environment in base and overlay, nested in lists", () => {
  process.env.ACME_BOT_TOKEN = "xoxb-test";
  delete process.env.ACME_UNSET_VAR;
  const id = deployment(
    [
      "identity:",
      "  assistant_name: ${ACME_UNSET_VAR:-Botley}",
      "  prompt_files: [\"${ACME_UNSET_VAR:-}\", \"/srv/${ACME_UNSET_VAR:-acme}/soul.md\"]",
      "time:",
      "  default_timezone: ${ACME_UNSET_VAR}",
      "",
    ].join("\n"),
    "platforms:\n  slack:\n    bot_token: ${ACME_BOT_TOKEN}\n    port: 3000\n",
  );
  const config = loadDeploymentConfig(id);
  assert.equal(config.identity.assistant_name, "Botley");
  assert.deepEqual(config.identity.prompt_files, ["", "/srv/acme/soul.md"]);
  assert.equal(config.time.default_timezone, "");
  assert.equal(config.platforms.slack.bot_token, "xoxb-test");
  assert.equal(config.platforms.slack.port, 3000);
});

test("${VAR:-default} falls back when VAR is set but empty", { todo: "uses ?? so an empty env var (e.g. `VAR=` in .env) wins over the default, unlike shell :- semantics" }, () => {
  process.env.ACME_EMPTY_VAR = "";
  const id = deployment("time:\n  default_timezone: ${ACME_EMPTY_VAR:-UTC}\n");
  assert.equal(loadDeploymentConfig(id).time.default_timezone, "UTC");
});

test("a malformed scopes block fails startup rather than loading unrestricted", () => {
  const id = deployment("scopes:\n  enabled: \"yes\"\n");
  assert.throws(() => loadDeploymentConfig(id), /Invalid scopes config in .*deployment\.yaml: `scopes\.enabled`/);
});

test("scope errors introduced by the overlay name both files", () => {
  const id = deployment(
    "scopes:\n  enabled: true\n  rules: []\n",
    "scopes:\n  rules:\n    - id: alpha\n      channels: [\"#alpha\"]\n",
  );
  assert.throws(
    () => loadDeploymentConfig(id),
    (err) => /deployment\.yaml \+ .*deployment\.local\.yaml/.test(err.message) && /must declare `workspace`/.test(err.message),
  );
});

test("the tracked example deployment loads and validates", () => {
  delete process.env.STRANGER_AGENTS_GATEWAY_CONFIG_DIR;
  const config = loadDeploymentConfig("example");
  assert.equal(config.deployment.id, "example");
  assert.equal(config.__meta.deploymentId, "example");
});
