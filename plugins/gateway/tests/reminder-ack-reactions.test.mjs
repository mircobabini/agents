import test from "node:test";
import assert from "node:assert/strict";
import { isReminderAckReaction } from "../src/services/reminders/ack-reactions.js";
import { baseReactionName } from "../src/platforms/slack/reaction-name.js";

test("baseReactionName strips skin tone, colons and whitespace", () => {
  assert.equal(baseReactionName("+1::skin-tone-4"), "+1");
  assert.equal(baseReactionName(" :green_tick: "), "green_tick");
  assert.equal(baseReactionName("eyes"), "eyes");
  assert.equal(baseReactionName(undefined), "");
});

test("built-in check and thumbs-up reactions acknowledge a reminder", () => {
  for (const name of ["white_check_mark", "heavy_check_mark", "ballot_box_with_check", "+1", "thumbsup"]) {
    assert.equal(isReminderAckReaction(name), true, name);
  }
});

test("skin-tone variants match their base name", () => {
  assert.equal(isReminderAckReaction("+1::skin-tone-2"), true);
  assert.equal(isReminderAckReaction("thumbsup::skin-tone-5", {}), true);
});

test("unrelated and empty reactions do not acknowledge", () => {
  assert.equal(isReminderAckReaction("eyes"), false);
  assert.equal(isReminderAckReaction("green_tick"), false);
  assert.equal(isReminderAckReaction(""), false);
  assert.equal(isReminderAckReaction(undefined, { ack_reactions: ["green_tick"] }), false);
});

test("a deployment adds custom emoji names through reminders.ack_reactions", () => {
  const config = { ack_reactions: ["green_tick", ":team-done:", " "] };
  assert.equal(isReminderAckReaction("green_tick", config), true);
  assert.equal(isReminderAckReaction("team-done", config), true);
  assert.equal(isReminderAckReaction("white_check_mark", config), true);
  assert.equal(isReminderAckReaction("eyes", config), false);
});

test("a configured name written with a skin-tone suffix matches every tone", () => {
  const config = { ack_reactions: ["raised_hand::skin-tone-3"] };
  assert.equal(isReminderAckReaction("raised_hand", config), true);
  assert.equal(isReminderAckReaction("raised_hand::skin-tone-5", config), true);
  assert.equal(isReminderAckReaction("wave::skin-tone-3", config), false);
});

test("a single name written as a scalar is read as a one-item list", () => {
  assert.equal(isReminderAckReaction("green_tick", { ack_reactions: "green_tick" }), true);
  assert.equal(isReminderAckReaction("eyes", { ack_reactions: "green_tick" }), false);
});

test("a malformed ack_reactions value is ignored", () => {
  assert.equal(isReminderAckReaction("green_tick", { ack_reactions: { green_tick: true } }), false);
  assert.equal(isReminderAckReaction("42", { ack_reactions: [42, null] }), false);
  assert.equal(isReminderAckReaction("+1", { ack_reactions: null }), true);
});
