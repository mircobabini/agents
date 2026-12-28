import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const config = { identity: { assistant_name: "Botley" }, deployment: { name: "test" } };

function stableFor(context, memories = []) {
  return buildSystemPromptParts({ config, context, profile: null, memories, history: [] }).stable;
}

test("supplied data beats recalled memory on every surface and permission level", () => {
  const rule = "- Data the user supplies in this turn (pasted text, attached files or sheets) overrides recalled memories on the same subject. When they conflict, use the supplied data and say so. A tool result from this turn that contradicts the supplied data wins over it; say which source you used.";
  for (const context of [
    { platform: "slack", permissionLevel: "admin", userName: "Alex", workspace: "acme" },
    { platform: "discord", permissionLevel: "chat", userName: "Stranger", workspace: "g1" },
    { platform: "web", permissionLevel: "team", userName: "Jordan", workspace: "example" },
  ]) {
    const stable = stableFor(context, [{ content: "Bounty for issue 12 was $200." }]);
    assert.ok(stable.includes(rule), `expected the supplied-data rule for ${context.platform}/${context.permissionLevel}`);
    // Sits with the memory rules, not behind a topic keyword.
    const memoryRule = stable.indexOf("- Topic-Relevant Memories, when present");
    assert.ok(memoryRule !== -1 && stable.indexOf(rule) > memoryRule);
  }
});

test("supplied-data rule needs no memories or keywords to appear", () => {
  const stable = stableFor({ platform: "slack", permissionLevel: "chat", userName: "Pat", workspace: "acme" });
  assert.match(stable, /overrides recalled memories on the same subject/);
});
