import { test } from "node:test";
import assert from "node:assert/strict";
import { detectStopCommand } from "../src/runtime/thread-utils.js";
import { normalizeSlackText } from "../src/platforms/slack/helpers.js";

const BOT = "U0BOT0001";
const norm = (text) => normalizeSlackText(text, { botUserId: BOT, botName: "Botley" });

test("stop with the bot mention before or after still stops", () => {
  for (const raw of [`<@${BOT}> stop`, `stop <@${BOT}>`, `quit <@${BOT}>`, `nvm <@${BOT}>`, `never mind <@${BOT}>`, `stop <@${BOT}>.`, `nvm <@${BOT}>!`]) {
    assert.equal(detectStopCommand(norm(raw), "Botley"), true, raw);
  }
});

test("named stop forms still match", () => {
  assert.equal(detectStopCommand("Botley, stop", "Botley"), true);
  assert.equal(detectStopCommand("stop Botley", "Botley"), true);
});

test("a question that mentions stopping is not a stop", () => {
  assert.equal(detectStopCommand(norm(`<@U0PEER123> should we stop <@${BOT}> from posting here?`), "Botley"), false);
});
