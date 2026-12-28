import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const config = { identity: { assistant_name: "Botley" }, deployment: { name: "test" } };
const build = (context) => buildSystemPromptParts({
  config,
  context: { platform: "slack", permissionLevel: "admin", userName: "Zack", workspace: "w1", ...context },
  profile: null,
  memories: [],
  history: [],
});

test("a direct @mention tells the model it was tagged and to read where", () => {
  const { dynamic, stable } = build({ isBotMention: true });
  assert.ok(dynamic.includes("## Direct Mention"));
  assert.ok(dynamic.includes("@mentioned you (Botley)"));
  assert.ok(!stable.includes("## Direct Mention"), "per-turn note must stay out of the cached stable prompt");
});

test("no direct-mention note when the bot was not @mentioned", () => {
  const { dynamic } = build({ isBotMention: false });
  assert.ok(!dynamic.includes("## Direct Mention"));
});

test("participation rules distinguish multi-bot asks from asks aimed only at another bot", () => {
  const { stable } = build({});
  assert.ok(stable.includes("@Other @You what do you think?"));
  assert.ok(stable.includes("@Other what do you think of @You?"));
  assert.ok(stable.includes("[NO_REPLY]"));
});

test("direct-mention note instructs [NO_REPLY] when only talked about and flags stripped platform mentions", () => {
  const { dynamic } = build({ isBotMention: true, selfMentionStripped: true });
  assert.ok(dynamic.includes("Your own @mention was removed by the platform"));
  assert.ok(dynamic.includes("[NO_REPLY]"));
});

test("a delegated identity is named in the direct-mention note", () => {
  const { dynamic } = build({ isBotMention: true, replyingAs: { userId: "U0SAGE", name: "Sage" } });
  assert.ok(dynamic.includes("@mentioned you (Sage)"));
});
