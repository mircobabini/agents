import { test } from "node:test";
import assert from "node:assert/strict";
import { isModelFooterChannel, mergeConfigs, resolveAcl } from "../src/runtime/acl.js";

test("workspace model_policy_overrides merge into resolved acl", () => {
  const acl = resolveAcl({
    deployment: {
      acl: {
        profiles: {
          "chat-default": {
            model_policy_overrides: {
              "chat-default": {
                reasoning_effort: "low",
                tiers: { mid: "global-mid" },
              },
            },
          },
        },
        workspaces: {
          acme: {
            model_policy_overrides: {
              "chat-default": {
                tiers: { base: "acme-base" },
              },
            },
          },
        },
      },
    },
    context: { workspace: "acme", permissionLevel: "user" },
    profileName: "chat-default",
    profile: {},
  });

  assert.deepEqual(acl.model_policy_overrides, {
    "chat-default": {
      reasoning_effort: "low",
      tiers: {
        base: "acme-base",
        mid: "global-mid",
      },
    },
  });
});

test("policy override deep-merge keeps inherited policy keys", () => {
  const policy = mergeConfigs(
    {
      strategy: "auto",
      classifier_model: "classifier",
      reasoning_effort: "medium",
      tiers: {
        base: "global-base",
        mid: "global-mid",
        top: "global-top",
      },
    },
    {
      tiers: {
        base: "workspace-base",
      },
    },
  );

  assert.deepEqual(policy, {
    strategy: "auto",
    classifier_model: "classifier",
    reasoning_effort: "medium",
    tiers: {
      base: "workspace-base",
      mid: "global-mid",
      top: "global-top",
    },
  });
});

test("model_footer_channels limits the model footer to listed channels", () => {
  const deployment = {
    acl: { workspaces: { community: { model_footer_channels: ["#bot-debug", "C123"] } } },
  };
  const at = (context) => isModelFooterChannel(deployment, { workspace: "community", ...context });
  assert.equal(at({ channelName: "bot-debug", channelId: "C999" }), true);
  assert.equal(at({ channelName: "general", channelId: "C123" }), true);
  assert.equal(at({ channelName: "general", channelId: "C456" }), false);
  assert.equal(at({ channelName: "dm", channelId: "D1", isDM: true }), false);
  assert.equal(isModelFooterChannel(deployment, { workspace: "other", channelName: "general" }), true);
  assert.equal(isModelFooterChannel({}, { workspace: "community", isDM: true }), true);
});
