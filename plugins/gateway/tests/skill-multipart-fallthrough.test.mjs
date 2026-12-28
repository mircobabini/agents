import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import {
  canDelegateSkillFromChat,
  detectAndRoute,
  isBuriedSkillMention,
} from "../src/runtime/skills/index.js";
import { buildClassifierPrompt } from "../src/runtime/skills/intent.js";

const BG_SKILLS = [{ name: "background-agent", gate_patterns: ["\\bbackground\\b"] }];

test("isBuriedSkillMention detects multi-paragraph replies with skill mention after paragraph 1", () => {
  const digestReply = [
    "I uploaded the Anthropic amendment and reviewed the OpenRouter breach.",
    "We can kick off a background agent to research the Firecrawl v1 to v2 migration.",
    "I'm already home from the flight so ignore check-in mail.",
  ].join("\n\n");
  assert.equal(isBuriedSkillMention(digestReply, BG_SKILLS), true);

  const directMultiParagraph = [
    "Kick off a background agent to research Firecrawl v1 to v2 migration:",
    "- Check all callers\n- Write a plan under notes/",
  ].join("\n\n");
  assert.equal(isBuriedSkillMention(directMultiParagraph, BG_SKILLS), false);

  assert.equal(isBuriedSkillMention("kick off a background agent to fix the tests", BG_SKILLS), false);

  // Greeting-only opening paragraph also falls through to chat (which still holds run_skill).
  assert.equal(isBuriedSkillMention("Hey,\n\nkick off a background agent to fix the tests", BG_SKILLS), true);
  assert.equal(isBuriedSkillMention("Hey, kick off a background agent to fix the tests", BG_SKILLS), false);

  // Leading inlined attachment blocks are stripped before paragraph inspection.
  const withLeadingAttachment = [
    "--- Attached file: notes.md ---\nSome context without keywords\n--- End of notes.md ---",
    "Kick off a background agent to fix the tests",
  ].join("\n\n");
  assert.equal(isBuriedSkillMention(withLeadingAttachment, BG_SKILLS), false);
});

test("canDelegateSkillFromChat delegates to isToolAllowed (including wildcard deny and empty allow)", () => {
  assert.equal(canDelegateSkillFromChat({ tools: { enabled: true, allow: ["run_skill"] } }), true);
  assert.equal(canDelegateSkillFromChat({ tools: { enabled: true, allow: ["*"] } }), true);
  assert.equal(canDelegateSkillFromChat({ tools: { enabled: true, allow: ["*"], deny: ["run_skill"] } }), false);
  assert.equal(canDelegateSkillFromChat({ tools: { enabled: true, allow: ["*"], deny: ["*"] } }), false);
  assert.equal(canDelegateSkillFromChat({ tools: { enabled: true, allow: [] } }), false);
  assert.equal(canDelegateSkillFromChat({ tools: { enabled: false, allow: ["run_skill"] } }), false);
  assert.equal(canDelegateSkillFromChat({ tools: { enabled: true, allow: ["read_file"] } }), false);
});

test("detectAndRoute falls through on buried skill mention when chat can run_skill", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "skills-buried-"));
  const skillDir = path.join(dir, "background-agent");
  mkdirSync(skillDir);
  writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: background-agent\ndescription: Run task in background\ngate_patterns:\n  - \"\\\\bbackground\\\\b\"\nparams:\n  - name: TASK\n    required: true\n---\nDo {{TASK}}\n",
  );
  const text = [
    "Archive those DigitalOcean alerts and ignore the flight reminder.",
    "Also kick off a background agent to research the Firecrawl v2 migration.",
  ].join("\n\n");
  const result = await detectAndRoute({
    deployment: { skills: { dir } },
    context: { userId: "U1", channelId: "D1", isDM: true },
    acl: { tools: { enabled: true, allow: ["run_skill"] }, skills: { enabled: true, allowed: ["*"] } },
    text,
    history: [],
    client: {},
  });
  assert.equal(result, null);
});

test("buildClassifierPrompt instructs null for multi-part replies containing a side skill request", () => {
  const prompt = buildClassifierPrompt("Archive alerts. Also kick off a background agent.", BG_SKILLS, []);
  assert.match(prompt, /multi-part message/i);
  assert.match(prompt, /respond null/i);
});
