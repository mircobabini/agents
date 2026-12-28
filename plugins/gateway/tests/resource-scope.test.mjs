import test from "node:test";
import assert from "node:assert/strict";

import { checkResourceInScope, resolveConversationScope, validateScopesConfig } from "../src/runtime/resource-scope.js";
import { sanitizeRepo } from "../src/runtime/github-tools.js";

const deployment = {
  scopes: {
    enabled: true,
    default: "open",
    rules: [
      {
        id: "project-alpha",
        workspace: "T_TEST_001",
        channels: ["C_TEST_001", "#project-alpha"],
        resources: { "github.repo": ["acme/alpha-*", "acme/shared-tooling"] },
      },
      {
        id: "project-beta",
        channels: ["C_TEST_002"],
        resources: { "github.repo": [] },
      },
    ],
  },
};

const inAlpha = { workspace: "T_TEST_001", channelId: "C_TEST_001", channelName: "project-alpha" };
const inBeta = { workspace: "T_TEST_001", channelId: "C_TEST_002", channelName: "project-beta" };
const elsewhere = { workspace: "T_TEST_001", channelId: "C_TEST_999", channelName: "general" };

function repoCheck(context, value, config = deployment) {
  return checkResourceInScope({ deployment: config, context, resource: "github.repo", value });
}

test("a deployment without scopes is unrestricted", () => {
  assert.equal(resolveConversationScope({}, inAlpha).mode, "open");
  assert.equal(resolveConversationScope({ scopes: { enabled: false, rules: [] } }, inAlpha).mode, "open");
  assert.equal(repoCheck(inAlpha, "someone/anything", {}).ok, true);
});

test("a channel matches its rule by id or by name", () => {
  assert.equal(resolveConversationScope(deployment, inAlpha).id, "project-alpha");
  assert.equal(resolveConversationScope(deployment, { workspace: "T_TEST_001", channelName: "#project-alpha" }).id, "project-alpha");
  assert.equal(
    resolveConversationScope(deployment, { workspace: "t_test_001", channelId: "c_test_001" }).id,
    "project-alpha",
    "matching is case-insensitive",
  );
  assert.equal(
    resolveConversationScope(deployment, { channelId: "C_TEST_002" }).id,
    "project-beta",
    "a rule without a workspace applies wherever its channel id appears",
  );
});

test("values inside the scope are allowed, including wildcards", () => {
  assert.equal(repoCheck(inAlpha, "acme/alpha-web").ok, true);
  assert.equal(repoCheck(inAlpha, "acme/alpha-api").ok, true);
  assert.equal(repoCheck(inAlpha, "acme/shared-tooling").ok, true);
  assert.equal(repoCheck(inAlpha, "ACME/Alpha-Web").ok, true, "comparison is case-insensitive");
});

test("a value belonging to another scope is refused, and the message says what is in scope", () => {
  const result = repoCheck(inAlpha, "acme/beta-web");
  assert.equal(result.ok, false);
  assert.match(result.message, /out of scope/i);
  assert.match(result.message, /project-alpha/);
  assert.match(result.message, /acme\/alpha-\*/);
});

test("a wildcard does not leak across a prefix boundary", () => {
  assert.equal(repoCheck(inAlpha, "other-org/alpha-web").ok, false);
  assert.equal(repoCheck(inAlpha, "acme/alpha").ok, false, "alpha-* requires the separator");
});

test("a wildcard does not cross a path separator", () => {
  // `fetch()` resolves dot segments, so a value that matched here would reach
  // /repos/acme/beta-web/issues — a repository in another scope.
  assert.equal(repoCheck(inAlpha, "acme/alpha-web/../../acme/beta-web").ok, false);
  assert.equal(repoCheck(inAlpha, "acme/alpha-web/x").ok, false);
});

test("sanitizeRepo rejects anything that is not exactly owner/name", () => {
  assert.equal(sanitizeRepo("acme/alpha-web"), "acme/alpha-web");
  assert.equal(sanitizeRepo("acme/alpha.web"), "acme/alpha.web", "dots are legal inside a name");
  assert.equal(sanitizeRepo("acme/alpha-web/../../acme/beta-web"), null);
  assert.equal(sanitizeRepo("acme/../beta"), null);
  assert.equal(sanitizeRepo("acme//beta"), null);
  assert.equal(sanitizeRepo("acme/alpha-web/x"), null);
  assert.equal(sanitizeRepo("acme"), null);
  assert.equal(sanitizeRepo(""), null);
  assert.equal(sanitizeRepo("../../acme/beta"), null);
});

test("an empty list means the scope has none of that resource", () => {
  const result = repoCheck(inBeta, "acme/alpha-web");
  assert.equal(result.ok, false);
  assert.match(result.message, /has no github\.repo in scope/i);
});

test("a resource the rule does not mention stays unrestricted", () => {
  const result = checkResourceInScope({ deployment, context: inAlpha, resource: "jira.project", value: "ANYTHING" });
  assert.equal(result.ok, true);
});

test("a namespace differing only in case still matches its rule", () => {
  const config = {
    scopes: {
      enabled: true,
      rules: [{ id: "project-alpha", channels: ["C_TEST_001"], resources: { "GitHub.Repo": ["acme/alpha-*"] } }],
    },
  };
  assert.equal(repoCheck(inAlpha, "acme/beta-web", config).ok, false);
});

test("an unmatched channel follows the deployment default", () => {
  assert.equal(repoCheck(elsewhere, "acme/beta-web").ok, true);

  const denyByDefault = { scopes: { ...deployment.scopes, default: "deny" } };
  const result = repoCheck(elsewhere, "acme/beta-web", denyByDefault);
  assert.equal(result.ok, false);
  assert.match(result.message, /no configured scope/i);
});

test("a conversation with no channel metadata falls back to the default", () => {
  assert.equal(repoCheck({}, "acme/alpha-web").ok, true);
  const denyByDefault = { scopes: { ...deployment.scopes, default: "deny" } };
  assert.equal(repoCheck({}, "acme/alpha-web", denyByDefault).ok, false);
});

test("a rule bound to a workspace does not apply in another one", () => {
  const otherWorkspace = { workspace: "T_TEST_002", channelName: "project-alpha" };
  assert.equal(resolveConversationScope(deployment, otherWorkspace).mode, "open");
  assert.equal(resolveConversationScope(deployment, { ...otherWorkspace, channelId: "C_TEST_001" }).mode, "open");
});

test("the channel id decides, even when another rule's name matches first", () => {
  const config = {
    scopes: {
      enabled: true,
      rules: [
        { id: "project-alpha", workspace: "T_TEST_001", channels: ["#shared"], resources: { "github.repo": ["acme/alpha-*"] } },
        { id: "project-beta", channels: ["C_TEST_002"], resources: { "github.repo": ["acme/beta-*"] } },
      ],
    },
  };
  const context = { workspace: "T_TEST_001", channelId: "C_TEST_002", channelName: "shared" };
  assert.equal(resolveConversationScope(config, context).id, "project-beta");
});

test("validateScopesConfig accepts a well-formed block and no block at all", () => {
  assert.doesNotThrow(() => validateScopesConfig({}));
  assert.doesNotThrow(() => validateScopesConfig(deployment));
});

test("validateScopesConfig rejects a misconfiguration instead of failing open", () => {
  const cases = [
    [{ scopes: { enabled: true, default: "denyy", rules: [] } }, /scopes\.default/],
    [{ scopes: { enabled: "yes", rules: [] } }, /scopes\.enabled/],
    [{ scopes: { enabled: true, rules: {} } }, /scopes\.rules/],
    [{ scopes: { enabled: true, rules: [{ channels: ["C_TEST_001"] }] } }, /\.id is required/],
    [{ scopes: { enabled: true, rules: [{ id: "a", channels: [] }] } }, /\.channels/],
    [{ scopes: { enabled: true, rules: [{ id: "a", channels: ["#name"] }] } }, /must declare `workspace`/],
    [
      { scopes: { enabled: true, rules: [{ id: "a", channels: ["C_TEST_001"], resources: { "github.repos": [] } }] } },
      /unknown namespace/,
    ],
    [
      { scopes: { enabled: true, rules: [{ id: "a", channels: ["C_TEST_001"], resources: { "github.repo": "acme/alpha-*" } }] } },
      /must be a list/,
    ],
    [
      { scopes: { enabled: true, rules: [{ id: "a", channels: ["C_TEST_001"], resources: { "not a namespace": [] } }] } },
      /dotted lowercase name/,
    ],
    [
      {
        scopes: {
          enabled: true,
          rules: [{ id: "a", channels: ["C_TEST_001"] }, { id: "a", channels: ["C_TEST_002"] }],
        },
      },
      /more than one rule/,
    ],
  ];
  for (const [config, expected] of cases) {
    assert.throws(() => validateScopesConfig(config), expected, JSON.stringify(config));
  }
});
