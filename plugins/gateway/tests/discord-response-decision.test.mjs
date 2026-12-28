import { test } from "node:test";
import assert from "node:assert/strict";
import { isDirectAddress, isThreadBusy, shouldRespond } from "../src/platforms/discord/response-decision.js";

// Deterministic heuristic branches only (no LLM call):
// self/bot filter, explicit mention, direct address, thread-busy cooldown, too-short.
const BOT = "BOT123";
const t = (ms) => ms;

test("no new messages → no response", async () => {
  const r = await shouldRespond({ newMessages: [], botId: BOT });
  assert.equal(r.respond, false);
});

test("message from self is ignored", async () => {
  const r = await shouldRespond({ newMessages: [{ user_id: BOT, content: "hello?" }], botId: BOT });
  assert.equal(r.respond, false);
  assert.match(r.reason, /self or bot/);
});

test("message from another bot is ignored", async () => {
  const r = await shouldRespond({ newMessages: [{ user_id: "X", isBot: true, content: "hi?" }], botId: BOT });
  assert.equal(r.respond, false);
});

test("explicit @mention of self responds", async () => {
  const r = await shouldRespond({ newMessages: [{ user_id: "U1", content: `hey <@${BOT}> look` }], botId: BOT });
  assert.equal(r.respond, true);
  assert.equal(r.action, "respond");
});

test("nickname mention <@!id> of self responds", async () => {
  const r = await shouldRespond({ newMessages: [{ user_id: "U1", content: `<@!${BOT}> ping` }], botId: BOT });
  assert.equal(r.respond, true);
});

test("direct address responds", async () => {
  const r = await shouldRespond({ newMessages: [{ user_id: "U1", content: "hey Botley can you help" }], botId: BOT, assistantName: "Botley" });
  assert.equal(r.respond, true);
  assert.equal(r.reason, "direct address");
});

test("isDirectAddress requires assistant name and rejects greetings to others", () => {
  for (const text of ["Hi admin2314", "Hey David, check this", "hey can you help", "Botleys are cool"]) {
    assert.equal(isDirectAddress(text, "Botley"), false, text);
  }
  for (const text of ["Botley?", "Hi, Botley!", "Hello @Botley"]) {
    assert.equal(isDirectAddress(text, "Botley"), true, text);
  }
});

test("busy human thread is suppressed without @mention", async () => {
  const base = Date.now();
  const threadMessages = [
    { user_id: BOT, isBot: true, content: "prior", ts: t(base) },
    { user_id: "U1", content: "a?", ts: t(base + 1000) },
    { user_id: "U2", content: "b?", ts: t(base + 2000) },
    { user_id: "U1", content: "c?", ts: t(base + 3000) },
  ];
  assert.equal(isThreadBusy({ threadMessages, botId: BOT }), true);
  const r = await shouldRespond({
    newMessages: [threadMessages[3]],
    threadMessages,
    botId: BOT,
  });
  assert.equal(r.respond, false);
  assert.equal(r.reason, "suppressed:thread_busy");
});

test("@mention overrides busy-thread suppression", async () => {
  const base = Date.now();
  const threadMessages = [
    { user_id: "U1", content: "a?", ts: t(base) },
    { user_id: "U2", content: "b?", ts: t(base + 1000) },
    { user_id: "U3", content: "c?", ts: t(base + 2000) },
    { user_id: "U1", content: `<@${BOT}> thoughts?`, ts: t(base + 3000) },
  ];
  const r = await shouldRespond({
    newMessages: [threadMessages[3]],
    threadMessages,
    botId: BOT,
  });
  assert.equal(r.respond, true);
});

test("too-short message is ignored without LLM", async () => {
  const r = await shouldRespond({ newMessages: [{ user_id: "U1", content: "ok" }], botId: BOT });
  assert.equal(r.respond, false);
  assert.match(r.reason, /too short/);
});

// Discord snowflake helpers — production toEntry used to pass msg.id here.
const DISCORD_EPOCH = 1_420_070_400_000n;
function snowflakeAt(ms) {
  return String(((BigInt(ms) - DISCORD_EPOCH) << 22n) | 1n);
}

test("busy thread still suppresses when ts is a Discord snowflake string", async () => {
  // Regression for council Critical on PR #114: toEntry used msg.id (snowflake)
  // and messageTsMs treated it as already-ms, collapsing the 5-min window.
  const base = Date.now();
  const threadMessages = [
    { user_id: BOT, isBot: true, content: "prior", ts: snowflakeAt(base) },
    { user_id: "U1", content: "a?", ts: snowflakeAt(base + 60_000) },
    { user_id: "U2", content: "b?", ts: snowflakeAt(base + 120_000) },
    { user_id: "U1", content: "c?", ts: snowflakeAt(base + 180_000) },
  ];
  assert.equal(isThreadBusy({ threadMessages, botId: BOT, nowMs: base + 180_000 }), true);
  const r = await shouldRespond({
    newMessages: [threadMessages[3]],
    threadMessages,
    botId: BOT,
  });
  assert.equal(r.respond, false);
  assert.equal(r.reason, "suppressed:thread_busy");
});

test("snowflake-spaced humans outside the 5-min window do not suppress", () => {
  const now = Date.now();
  const threadMessages = [
    { user_id: "U1", content: "old 1?", ts: snowflakeAt(now - 600_000) },
    { user_id: "U2", content: "old 2?", ts: snowflakeAt(now - 500_000) },
    { user_id: "U3", content: "old 3?", ts: snowflakeAt(now - 400_000) },
    { user_id: "U1", content: "fresh?", ts: snowflakeAt(now) },
  ];
  assert.equal(isThreadBusy({ threadMessages, botId: BOT, nowMs: now }), false);
});
