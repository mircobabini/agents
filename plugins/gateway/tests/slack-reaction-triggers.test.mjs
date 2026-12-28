import { test } from "node:test";
import assert from "node:assert/strict";
import { findConfiguredReactionTrigger } from "../src/platforms/slack/workspace-client.js";

const deployment = {
  reactions: {
    triggers: [
      {
        name: "ticket-write-confirmation",
        emojis: ["+1", "thumbsup", "thumbs_up"],
        message_text_matches: ["Ticket Write Preview", "\\bConfirm\\?"],
        prompt: "confirm",
      },
      {
        name: "negative-feedback",
        emojis: ["red_circle"],
        prompt: "feedback",
      },
    ],
  },
};

test("thumbs-up reaction matches configured write-preview messages", () => {
  const trigger = findConfiguredReactionTrigger({
    deployment,
    reaction: "+1::skin-tone-3",
    messageText: "Confirm?\nTools: :wrench: Ticket Write Preview",
  });
  assert.equal(trigger?.name, "ticket-write-confirmation");
});

test("thumbs-up reaction does not trigger on unrelated messages", () => {
  const trigger = findConfiguredReactionTrigger({
    deployment,
    reaction: "+1",
    messageText: "Sounds like you want the `site-debug` skill. React with :+1: to run it.",
  });
  assert.equal(trigger, null);
});

test("non-accept reaction can still use generic configured triggers", () => {
  const trigger = findConfiguredReactionTrigger({
    deployment,
    reaction: "red_circle",
    messageText: "bad reply",
  });
  assert.equal(trigger?.name, "negative-feedback");
});

const { SlackWorkspaceClient, claimReactionTrigger, resetReactionTriggerClaims } = await import("../src/platforms/slack/workspace-client.js");

test("claimReactionTrigger fires a once_per_message trigger once per message", () => {
  resetReactionTriggerClaims();
  const trigger = { name: "ticket-write-confirmation", once_per_message: true };
  assert.equal(claimReactionTrigger({ trigger, channel: "C_TEST_001", ts: "1.1" }), true);
  assert.equal(claimReactionTrigger({ trigger, channel: "C_TEST_001", ts: "1.1" }), false);
  // Another message, or the same ts in another channel, is a separate claim.
  assert.equal(claimReactionTrigger({ trigger, channel: "C_TEST_001", ts: "1.2" }), true);
  assert.equal(claimReactionTrigger({ trigger, channel: "C_TEST_002", ts: "1.1" }), true);
  // Claims are per trigger.
  assert.equal(claimReactionTrigger({ trigger: { name: "other", once_per_message: true }, channel: "C_TEST_001", ts: "1.1" }), true);
});

test("claimReactionTrigger forgets a claim after seven days", () => {
  resetReactionTriggerClaims();
  const trigger = { name: "ticket-write-confirmation", once_per_message: true };
  const now = 1_000_000_000_000;
  assert.equal(claimReactionTrigger({ trigger, channel: "C_TEST_001", ts: "1.1", now }), true);
  assert.equal(claimReactionTrigger({ trigger, channel: "C_TEST_001", ts: "1.1", now: now + 6 * 86_400_000 }), false);
  assert.equal(claimReactionTrigger({ trigger, channel: "C_TEST_001", ts: "1.1", now: now + 8 * 86_400_000 }), true);
});

function makeWorkspace(triggerOverrides = {}) {
  const ws = new SlackWorkspaceClient({
    deployment: {
      reactions: {
        triggers: [{
          name: "ticket-write-confirmation",
          emojis: ["+1"],
          message_text_matches: ["Ticket Write Preview"],
          prompt: "{user} confirmed with :{emoji}:",
          ...triggerOverrides,
        }],
      },
    },
    workspace: "acme",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: { log() {}, warn() {}, error() {} },
  });
  const turns = [];
  ws.processMessage = async ({ event }) => { turns.push(event); };
  return { ws, turns };
}

const slackApi = {
  reactions: {
    get: async ({ timestamp }) => ({
      message: { ts: timestamp, thread_ts: "100.000", text: "Apply these fields?\nTools: :wrench: Ticket Write Preview" },
    }),
  },
  conversations: { info: async () => ({ channel: { name: "test-channel" } }) },
  chat: { postMessage: async () => ({ ok: true }) },
};

function reactionEvent(user, reaction = "+1") {
  return { user, reaction, event_ts: "200.000", item: { channel: "C_TEST_001", ts: "150.000" } };
}

test("a second reaction on an already-confirmed preview opens no turn when once_per_message is set", async () => {
  resetReactionTriggerClaims();
  const { ws, turns } = makeWorkspace({ once_per_message: true });
  assert.equal(await ws.handleConfiguredReactionTrigger({ event: reactionEvent("U_TEST_ALEX"), client: slackApi }), true);
  assert.equal(await ws.handleConfiguredReactionTrigger({ event: reactionEvent("U_TEST_SAM", "+1::skin-tone-2"), client: slackApi }), false);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].user, "U_TEST_ALEX");
  assert.equal(turns[0].thread_ts, "100.000");
});

test("without once_per_message every matching reaction still opens a turn", async () => {
  resetReactionTriggerClaims();
  const { ws, turns } = makeWorkspace();
  await ws.handleConfiguredReactionTrigger({ event: reactionEvent("U_TEST_ALEX"), client: slackApi });
  await ws.handleConfiguredReactionTrigger({ event: reactionEvent("U_TEST_SAM"), client: slackApi });
  assert.equal(turns.length, 2);
});

test("isOwnReactedMessage recognises the bot by user id, bot id, or the event's item_user", async () => {
  const { isOwnReactedMessage } = await import("../src/platforms/slack/workspace-client.js");
  const ids = { botUserId: "U_TEST_BOT", botId: "B_TEST_BOT" };
  assert.equal(isOwnReactedMessage({ ...ids, reacted: { user: "U_TEST_BOT" } }), true);
  assert.equal(isOwnReactedMessage({ ...ids, reacted: { bot_id: "B_TEST_BOT" } }), true);
  assert.equal(isOwnReactedMessage({ ...ids, reacted: null, itemUser: "U_TEST_BOT" }), true);
  assert.equal(isOwnReactedMessage({ ...ids, reacted: { user: "U_TEST_ALEX" } }), false);
  assert.equal(isOwnReactedMessage({ ...ids, reacted: { bot_id: "B_TEST_OTHER" } }), false);
});

test("an only_bot_messages trigger opens a turn on the bot's reply and none on a person's message", async () => {
  resetReactionTriggerClaims();
  const { ws, turns } = makeWorkspace({ only_bot_messages: true });
  ws.botUserId = "U_TEST_BOT";
  const byAuthor = (user) => ({
    ...slackApi,
    reactions: {
      get: async ({ timestamp }) => ({
        message: { ts: timestamp, thread_ts: "100.000", user, text: "Apply these fields?\nTools: :wrench: Ticket Write Preview" },
      }),
    },
  });
  assert.equal(await ws.handleConfiguredReactionTrigger({ event: reactionEvent("U_TEST_ALEX"), client: byAuthor("U_TEST_SAM") }), false);
  assert.equal(await ws.handleConfiguredReactionTrigger({ event: reactionEvent("U_TEST_ALEX"), client: byAuthor("U_TEST_BOT") }), true);
  assert.equal(turns.length, 1);
});
