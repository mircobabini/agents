import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const config = { identity: { assistant_name: "Botley" }, deployment: { name: "test" } };
const build = (platform) => buildSystemPromptParts({
  config,
  context: { platform, permissionLevel: "admin", userName: "Zack", workspace: "w1" },
  profile: null,
  memories: [],
  history: [],
});

test("the Slack prompt tells the model to put code references in code spans with ASCII operators", () => {
  const prompt = Object.values(build("slack")).join("\n");
  assert.ok(prompt.includes("Code policy: put every code reference"));
  assert.ok(prompt.includes("never `→`"));
});

test("the code policy line is Slack-only", () => {
  const prompt = Object.values(build("discord")).join("\n");
  assert.ok(!prompt.includes("Code policy: put every code reference"));
});

test("the Slack prompt warns against prefixing 6-digit numeric IDs with #", () => {
  const slackPrompt = Object.values(build("slack")).join("\n");
  assert.ok(slackPrompt.includes("Never prefix 6-digit numeric IDs"));
  assert.ok(slackPrompt.includes("color swatch"));
  assert.ok(slackPrompt.includes("Conversation 104201"));

  const discordPrompt = Object.values(build("discord")).join("\n");
  assert.ok(!discordPrompt.includes("Never prefix 6-digit numeric IDs"));
});
