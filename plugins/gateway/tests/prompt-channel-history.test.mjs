import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const baseConfig = {
  identity: { assistant_name: "Botley" },
  deployment: { name: "test" },
  history: { enabled: true },
};

const baseContext = {
  platform: "slack",
  permissionLevel: "admin",
  userName: "Alex",
  workspace: "acme",
  channelId: "C123ALERTS",
  channelName: "hosting-alerts",
};

test("no override: no Channel Context note", () => {
  const { dynamic } = buildSystemPromptParts({
    config: baseConfig,
    context: baseContext,
    profile: null,
    memories: [],
    history: [],
  });
  assert.ok(!dynamic.includes("## Channel Context"));
});

test("channel_context: false by channel name suppresses history and adds tool hint", () => {
  const config = {
    ...baseConfig,
    acl: { workspaces: { acme: { channels: { "hosting-alerts": { history: { channel_context: false } } } } } },
  };
  const { dynamic } = buildSystemPromptParts({
    config,
    context: baseContext,
    profile: null,
    memories: [],
    acl: { tools: { enabled: true, allow: ["*"] } },
    history: [],
  });
  assert.ok(dynamic.includes("## Channel Context"));
  assert.ok(dynamic.includes("not preloaded"));
  assert.ok(dynamic.includes("search_messages"));
  assert.ok(!dynamic.includes("Recent Channel History"));
});

test("channel_context: false by channel id works too", () => {
  const config = {
    ...baseConfig,
    acl: { workspaces: { acme: { channels: { C123ALERTS: { history: { channel_context: false } } } } } },
  };
  const { dynamic } = buildSystemPromptParts({
    config,
    context: baseContext,
    profile: null,
    memories: [],
    history: [],
  });
  assert.ok(dynamic.includes("## Channel Context"));
});

test("no tool hint when the profile has no history tools", () => {
  const config = {
    ...baseConfig,
    acl: { workspaces: { acme: { channels: { "hosting-alerts": { history: { channel_context: false } } } } } },
  };
  const { dynamic } = buildSystemPromptParts({
    config,
    context: baseContext,
    profile: null,
    memories: [],
    acl: { tools: { enabled: false, allow: [] } },
    history: [],
  });
  assert.ok(dynamic.includes("## Channel Context"));
  assert.ok(!dynamic.includes("search_messages"));
});

test("workspace-level history override applies to every channel in the workspace", () => {
  const config = {
    ...baseConfig,
    acl: { workspaces: { acme: { history: { channel_context: false } } } },
  };
  const { dynamic } = buildSystemPromptParts({
    config,
    context: { ...baseContext, channelName: "general", channelId: "C999" },
    profile: null,
    memories: [],
    history: [],
  });
  assert.ok(dynamic.includes("## Channel Context"));
});

test("channel_limit: 0 also suppresses channel history", () => {
  const config = {
    ...baseConfig,
    acl: { workspaces: { acme: { channels: { "hosting-alerts": { history: { channel_limit: 0 } } } } } },
  };
  const { dynamic } = buildSystemPromptParts({
    config,
    context: baseContext,
    profile: null,
    memories: [],
    history: [],
  });
  assert.ok(dynamic.includes("## Channel Context"));
});
