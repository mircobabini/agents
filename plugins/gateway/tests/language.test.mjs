import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveLanguageConfig,
  languagePromptSection,
} from "../src/runtime/language.js";

test("resolveLanguageConfig requires default", () => {
  assert.equal(resolveLanguageConfig({}, {}), null);
  assert.equal(resolveLanguageConfig({ language: { mirror: true } }, {}), null);
});

test("resolveLanguageConfig merges acl over deployment", () => {
  const cfg = resolveLanguageConfig(
    { language: { default: "en", mirror: true } },
    { language: { default: "it", mirror: false } },
  );
  assert.equal(cfg.name, "Italian");
  assert.equal(cfg.mirror, false);
});

test("languagePromptSection defaults to English with mirror guardrails", () => {
  const section = languagePromptSection({ name: "English", mirror: true });
  assert.match(section, /## Reply Language/);
  assert.match(section, /Default to English/);
  assert.match(section, /When in doubt, reply in English/);
  assert.doesNotMatch(section, /Italian question/);
});
