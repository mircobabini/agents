// Which Slack reactions acknowledge a fired reminder.
//
// The built-in set covers the standard check and thumbs-up emoji. Workspaces
// also have custom emoji (an uploaded green tick, say) that people use the
// same way; a deployment lists those names under `reminders.ack_reactions`.

import { baseReactionName } from "../../platforms/slack/reaction-name.js";

const DEFAULT_ACK_REACTIONS = new Set([
  "white_check_mark",
  "heavy_check_mark",
  "ballot_box_with_check",
  "+1",
  "thumbsup",
]);

// `ack_reactions` is a list of names; a single name written as a YAML scalar
// is read as a one-item list, so a hand-edit slip does not silently disable it.
function configuredAckReactions(remindersConfig) {
  const value = remindersConfig?.ack_reactions;
  const list = Array.isArray(value) ? value : [value];
  return list.filter((entry) => typeof entry === "string");
}

/**
 * True when `reaction` (the emoji name of a Slack reaction event) counts as
 * acknowledging a reminder: one of the built-in names, or one the deployment
 * added in `reminders.ack_reactions`. Skin-tone variants match their base name.
 */
export function isReminderAckReaction(reaction, remindersConfig = {}) {
  const name = baseReactionName(reaction);
  if (!name) return false;
  if (DEFAULT_ACK_REACTIONS.has(name)) return true;
  return configuredAckReactions(remindersConfig).some((candidate) => baseReactionName(candidate) === name);
}
