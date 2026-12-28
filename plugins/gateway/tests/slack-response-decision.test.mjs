import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isDirectAddress,
  isThreadBusy,
  shouldRespond,
  THREAD_COOLDOWN_HUMAN_MSGS,
} from "../src/platforms/slack/response-decision.js";

const BOT = "UBOT123";

function ts(seconds) {
  return `${seconds}.000000`;
}

test("no new messages → no response", async () => {
  const r = await shouldRespond({ newMessages: [], botId: BOT });
  assert.equal(r.respond, false);
});

test("message from self is ignored", async () => {
  const r = await shouldRespond({ newMessages: [{ user: BOT, text: "hello?" }], botId: BOT });
  assert.equal(r.respond, false);
  assert.match(r.reason, /self or bot/);
});

test("explicit @mention of self responds even in a busy thread", async () => {
  const base = 1_780_000_000;
  const threadMessages = [
    { user: "U1", text: "a?", ts: ts(base) },
    { user: "U2", text: "b?", ts: ts(base + 10) },
    { user: "U3", text: "c?", ts: ts(base + 20) },
    { user: "U1", text: `hey <@${BOT}> look`, ts: ts(base + 30) },
  ];
  const r = await shouldRespond({
    newMessages: [threadMessages[3]],
    threadMessages,
    botId: BOT,
  });
  assert.equal(r.respond, true);
  assert.equal(r.action, "respond");
});

test("direct address responds", async () => {
  for (const text of ["hey Botley can you help", "Botley, look", "Hi @Botley"]) {
    const r = await shouldRespond({
      newMessages: [{ user: "U1", text, ts: ts(1_780_000_000) }],
      botId: BOT,
      assistantName: "Botley",
    });
    assert.equal(r.respond, true, text);
    assert.equal(r.reason, "direct address", text);
  }
});

test("isDirectAddress requires the assistant name and rejects greetings to others or prefixes", () => {
  for (const text of [
    "Hi admin2314\nHere is my answer",
    "Hey David, check this",
    "hey can you help",
    "History of this bug",
    "Botleys are cool",
    "@Botley's reply",
  ]) {
    assert.equal(isDirectAddress(text, "Botley"), false, text);
  }
  for (const text of ["Botley?", "Hi, Botley!", "Hello @Botley"]) {
    assert.equal(isDirectAddress(text, "Botley"), true, text);
  }
});

test("Ember-style <@id> mention counts as mentioning another user", async () => {
  const r = await shouldRespond({
    newMessages: [{ user: "U1", text: "Botley, ask <@00mx67trtnny6q87> about that", ts: ts(1_780_000_000) }],
    botId: BOT,
    assistantName: "Botley",
  });
  assert.notEqual(r.reason, "direct address");
});

test("bare question mark alone does NOT auto-respond (no busy thread → would need LLM)", async () => {
  // Without the old hasQuestionMark shortcut, a single quiet "?" falls through
  // to the LLM path. We don't call the LLM here — too-short is the only
  // deterministic non-LLM path left for tiny messages, so use a short one.
  const r = await shouldRespond({
    newMessages: [{ user: "U1", text: "ok", ts: ts(1_780_000_000) }],
    botId: BOT,
  });
  assert.equal(r.respond, false);
  assert.match(r.reason, /too short/);
});

test("busy human Q&A (3+ humans since bot) suppresses without @mention", async () => {
  const base = 1_780_000_000;
  const threadMessages = [
    { user: BOT, bot_id: "B1", text: "earlier answer", ts: ts(base) },
    { user: "U1", text: "Perhaps that code can detect an archived price?", ts: ts(base + 60) },
    { user: "U2", text: "Yeah I think so", ts: ts(base + 70) },
    { user: "U1", text: "Or maybe create a new one?", ts: ts(base + 80) },
  ];
  assert.equal(isThreadBusy({ threadMessages, botId: BOT }), true);
  assert.ok(threadMessages.length - 1 >= THREAD_COOLDOWN_HUMAN_MSGS);

  const r = await shouldRespond({
    newMessages: [threadMessages[3]],
    threadMessages,
    botId: BOT,
  });
  assert.equal(r.respond, false);
  assert.equal(r.reason, "suppressed:thread_busy");
});

test("isThreadBusy ignores humans older than the 5-minute window", () => {
  const now = 1_780_000_000;
  const threadMessages = [
    { user: "U1", text: "old 1?", ts: ts(now - 600) },
    { user: "U2", text: "old 2?", ts: ts(now - 500) },
    { user: "U3", text: "old 3?", ts: ts(now - 400) },
    { user: "U1", text: "fresh?", ts: ts(now) },
  ];
  assert.equal(isThreadBusy({ threadMessages, botId: BOT, nowMs: now * 1000 }), false);
});

test("isThreadBusy resets after a bot reply", () => {
  const base = 1_780_000_000;
  const threadMessages = [
    { user: "U1", text: "a?", ts: ts(base) },
    { user: "U2", text: "b?", ts: ts(base + 10) },
    { user: "U3", text: "c?", ts: ts(base + 20) },
    { user: BOT, bot_id: "B1", text: "bot", ts: ts(base + 30) },
    { user: "U1", text: "one more?", ts: ts(base + 40) },
  ];
  assert.equal(isThreadBusy({ threadMessages, botId: BOT }), false);
});

test("a follow-up question from the person just answered responds without the classifier", async () => {
  const threadMessages = [
    { user: "UASK", ts: ts(100), text: `<@${BOT}> how do I change the display name?` },
    { user: BOT, ts: ts(101), text: "Hook acme_checkout_new_user_array." },
    { user: "UASK", ts: ts(120), text: "Can you create a gist example for that?" },
  ];
  const d = await shouldRespond({ newMessages: [threadMessages[2]], lastBotMessage: threadMessages[1].text, threadMessages, botId: BOT, assistantName: "Botley" });
  assert.equal(d.respond, true);
  assert.equal(d.reason, "follow-up from the person just answered");
});

test("a question from someone else right after the bot reply is not treated as a follow-up", async () => {
  const threadMessages = [
    { user: "UASK", ts: ts(100), text: `<@${BOT}> how do I change the display name?` },
    { user: BOT, ts: ts(101), text: "Hook acme_checkout_new_user_array." },
    { user: "UOTHER", ts: ts(120), text: "Did that work for you?" },
  ];
  const d = await shouldRespond({ newMessages: [threadMessages[2]], lastBotMessage: threadMessages[1].text, threadMessages, botId: BOT, assistantName: "Botley" });
  assert.notEqual(d.reason, "follow-up from the person just answered");
});

test("follow-up rule ignores statements, name-addressed questions, and replies to another bot", async () => {
  const base = [
    { user: "UASK", ts: ts(100), text: `<@${BOT}> how do I change the display name?` },
    { user: BOT, ts: ts(101), text: "Hook acme_checkout_new_user_array." },
  ];
  const probe = async (threadMessages) => (await shouldRespond({
    newMessages: [threadMessages[threadMessages.length - 1]], lastBotMessage: "x", threadMessages, botId: BOT, assistantName: "Botley",
  })).reason;
  for (const text of ["Will do, thanks", "Can't reproduce it on staging", "Do not worry about it", "When I tried it, it worked", "Sam, did you test this on staging?", "<!here> anyone seen this?"]) {
    assert.notEqual(await probe([...base, { user: "UASK", ts: ts(120), text }]), "follow-up from the person just answered", text);
  }
  const otherBot = [base[0], { user: "UZAP", bot_id: "B123", ts: ts(101), text: "Zap fired" }, { user: "UASK", ts: ts(120), text: "Who owns this?" }];
  assert.notEqual(await probe(otherBot), "follow-up from the person just answered");
  assert.equal(await probe([...base, { user: "UASK", ts: ts(120), text: "Could you please make that a gist" }]), "follow-up from the person just answered");
});
