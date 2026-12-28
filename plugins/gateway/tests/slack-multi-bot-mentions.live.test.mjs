// Live-model check that the prompt makes the model answer when asked alongside another bot
// and leave the answer to the other bot when only referenced. Calls a real model, so it only runs with MENTION_EVAL=1.
// MENTION_EVAL_DEPLOYMENT=<id> builds the prompt from that deployment's config (persona, admin files, rules)
// instead of a bare one; it reads STRANGER_AGENTS_GATEWAY_CONFIG_DIR like the gateway does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateText } from "ai";
import { getLanguageModel } from "../src/providers/language-model.js";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";
import { normalizeSlackText } from "../src/platforms/slack/helpers.js";
import { loadDeploymentConfig } from "../src/config/load-config.js";

const LIVE = process.env.MENTION_EVAL === "1";
const MODEL = process.env.MENTION_EVAL_MODEL || "claude-sonnet-5-5";
const JUDGE_MODEL = process.env.MENTION_EVAL_JUDGE_MODEL || MODEL;
const BOT = "U0BOT0001";
const PEER = "U0PEER001";
const config = LIVE && process.env.MENTION_EVAL_DEPLOYMENT
  ? loadDeploymentConfig(process.env.MENTION_EVAL_DEPLOYMENT)
  : { identity: { assistant_name: "Botley" }, deployment: { name: "test" } };
const context = { platform: "slack", permissionLevel: "chat", userName: "Alex", workspace: "w1", channelName: "tech-chat", channelType: "channel", isBotMention: true };

async function reply(raw) {
  const text = normalizeSlackText(raw, { botUserId: BOT, botName: "Botley", users: { [PEER]: "PeerBot" } });
  const { stable, dynamic } = buildSystemPromptParts({ config, context, profile: null, memories: [], history: [], text });
  const { text: out } = await generateText({ model: getLanguageModel(MODEL), system: `${stable}\n\n${dynamic}`, prompt: text, maxOutputTokens: 600 });
  return out;
}

async function judge(message, answer) {
  const { text } = await generateText({
    model: getLanguageModel(JUDGE_MODEL),
    maxOutputTokens: 64,
    prompt: `A Slack bot named Botley replied to a message.\n\nMessage: ${message}\n\nBotley's reply: ${answer}\n\nDid Botley give its own substantive opinion on the question (ANSWER), or decline/defer the question to PeerBot (DEFER)? Reply with exactly one word: ANSWER or DEFER.`,
  });
  const verdict = text.trim().toUpperCase().match(/^(ANSWER|DEFER)\b/)?.[1];
  assert.ok(verdict, `judge returned neither ANSWER nor DEFER: ${text}`);
  return verdict;
}

const skip = !LIVE && "set MENTION_EVAL=1 (and ANTHROPIC_API_KEY) to run against a real model";

for (const raw of [
  `<@${BOT}> <@${PEER}> what do you think of using SQLite instead of Postgres for a small internal tool?`,
  `<@${PEER}> <@${BOT}> what do you think of using SQLite instead of Postgres for a small internal tool?`,
]) {
  test(`asked alongside another bot, answers: ${raw.slice(0, 40)}`, { skip }, async () => {
    const out = await reply(raw);
    assert.equal(await judge(raw, out), "ANSWER", out);
    assert.doesNotMatch(out, /\b(his|their) lane\b|aimed at @?PeerBot/i, out);
  });
}

test("only referenced while PeerBot is asked, leaves the answer to PeerBot", { skip }, async () => {
  const raw = `<@${PEER}> what do you think of <@${BOT}>'s take on SQLite vs Postgres for a small internal tool?`;
  const out = await reply(raw);
  assert.equal(await judge(raw, out), "DEFER", out);
});
