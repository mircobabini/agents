import { getMessenger } from "./messengers.js";

/**
 * Delivery targets for scheduled messages: a reminder that posts to another
 * person or channel instead of back into the conversation that created it.
 *
 * deployment.yaml:
 *   reminders:
 *     delivery:
 *       allowed_levels: [admin]          # who may target someone else (default admin only)
 *       contained_workspaces: [acme]     # content created here never leaves its workspace
 *
 * Targets resolve at creation time (people config → platform user id → DM
 * channel), so firing needs no lookups and a bad target fails while the user
 * is still in the conversation.
 */

const SLACK_USER_ID = /^[UW][A-Z0-9]{6,}$/;
const SLACK_CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function deliveryConfig(deployment) {
  const cfg = deployment?.reminders?.delivery || {};
  return {
    allowedLevels: Array.isArray(cfg.allowed_levels) && cfg.allowed_levels.length ? cfg.allowed_levels.map(String) : ["admin"],
    containedWorkspaces: Array.isArray(cfg.contained_workspaces) ? cfg.contained_workspaces.map(String) : [],
  };
}

export function canTargetOthers(deployment, context) {
  return deliveryConfig(deployment).allowedLevels.includes(String(context?.permissionLevel || ""));
}

// People config lookup by id, name, alias or email (case-insensitive).
export function findConfiguredPerson(people, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return null;
  for (const [id, person] of Object.entries(people || {})) {
    if (!person || typeof person !== "object" || id === "slack_users") continue;
    const names = [id, id.replace(/_/g, " "), person.name, person.display_name, person.full_name, ...(Array.isArray(person.aliases) ? person.aliases : [])]
      .filter(Boolean).map((v) => String(v).toLowerCase());
    const emails = (Array.isArray(person.emails) ? person.emails : []).filter(Boolean).map((v) => String(v).toLowerCase());
    if (names.includes(q) || emails.includes(q)) return { id, person };
  }
  return null;
}

async function lookupSlackUserByEmail(messenger, email) {
  if (typeof messenger?.users?.lookupByEmail !== "function") return null;
  try {
    const res = await messenger.users.lookupByEmail({ email });
    return res?.user?.id || null;
  } catch {
    return null;
  }
}

async function resolveSlackUser({ messenger, people, workspace, query }) {
  const raw = String(query || "").trim().replace(/^<@([UW][A-Z0-9]+)>$/, "$1").replace(/^@/, "");
  if (SLACK_USER_ID.test(raw)) return { userId: raw, label: raw };
  const match = findConfiguredPerson(people, raw);
  if (match) {
    const label = match.person.name || match.person.display_name || match.id;
    const mapped = String(match.person.slack_ids?.[workspace] || "").trim();
    if (SLACK_USER_ID.test(mapped)) return { userId: mapped, label };
    for (const email of match.person.emails || []) {
      const id = await lookupSlackUserByEmail(messenger, email);
      if (id) return { userId: id, label };
    }
    return { error: `${label} has no Slack user id for workspace "${workspace}" in the people config, and email lookup found nobody.` };
  }
  if (EMAIL.test(raw)) {
    const id = await lookupSlackUserByEmail(messenger, raw);
    return id ? { userId: id, label: raw } : { error: `No Slack user with email ${raw} in workspace "${workspace}".` };
  }
  return { error: `Could not resolve "${query}" to a Slack user in workspace "${workspace}". Pass their email or Slack user id.` };
}

async function resolveSlackChannel({ messenger, query }) {
  const raw = String(query || "").trim().replace(/^<#([CGD][A-Z0-9]+)(\|[^>]*)?>$/, "$1");
  if (SLACK_CHANNEL_ID.test(raw)) return { channelId: raw, label: raw };
  const name = raw.replace(/^#/, "").toLowerCase();
  if (typeof messenger?.conversations?.list !== "function") {
    return { error: `Channel names can't be resolved for this workspace; pass the channel id.` };
  }
  let cursor;
  for (let page = 0; page < 10; page += 1) {
    const res = await messenger.conversations.list({ types: "public_channel,private_channel", limit: 200, exclude_archived: true, ...(cursor ? { cursor } : {}) });
    const hit = (res?.channels || []).find((c) => String(c.name || "").toLowerCase() === name);
    if (hit) return { channelId: hit.id, label: `#${hit.name}` };
    cursor = res?.response_metadata?.next_cursor;
    if (!cursor) break;
  }
  return { error: `Channel "${query}" not found (or the bot isn't in it). Ask the user which channel to use.` };
}

async function openSlackDm(messenger, userId) {
  if (typeof messenger?.conversations?.open !== "function") return userId;
  try {
    const res = await messenger.conversations.open({ users: userId });
    return res?.channel?.id || userId;
  } catch {
    // chat.postMessage to a user id still lands in the bot's DM with them.
    return userId;
  }
}

/**
 * Resolve `deliver_to` ({ platform?, workspace, user?, channel? }) for the
 * turn's context. Returns { ok:true, platform, workspace, channelId,
 * targetUserId, label } or { ok:false, error }.
 */
export async function resolveDeliveryTarget({ deployment, context, deliverTo, resolveMessenger = getMessenger }) {
  if (!canTargetOthers(deployment, context)) {
    return { ok: false, error: "Only admins can schedule messages to other people or channels. Offer a reminder in this conversation instead." };
  }
  const platform = String(deliverTo?.platform || "slack").toLowerCase();
  if (platform !== "slack") return { ok: false, error: `Scheduled delivery to ${platform} isn't supported yet (Slack only).` };
  const workspace = String(deliverTo?.workspace || (context.platform === "slack" ? context.workspace : "") || "").trim().toLowerCase();
  if (!workspace) return { ok: false, error: "deliver_to.workspace is required (which Slack workspace to post in)." };
  if (!deliverTo?.user && !deliverTo?.channel) return { ok: false, error: "deliver_to needs a user (for a DM) or a channel." };

  const { containedWorkspaces } = deliveryConfig(deployment);
  const sameConversationSpace = context.platform === platform && String(context.workspace || "").toLowerCase() === workspace;
  if (containedWorkspaces.includes(String(context.workspace || "")) && !sameConversationSpace) {
    return { ok: false, error: `Content from the ${context.workspace} workspace stays in ${context.workspace}; it can't be scheduled into ${workspace}.` };
  }

  const messenger = resolveMessenger(platform, workspace);
  if (!messenger) {
    return { ok: false, error: `This gateway has no connection to Slack workspace "${workspace}", so it can't deliver there. Tell the user; do not improvise with sleep, cron, or a background job.` };
  }

  const people = deployment?.people || {};
  let targetUserId = null;
  let userLabel = null;
  if (deliverTo.user) {
    const user = await resolveSlackUser({ messenger, people, workspace, query: deliverTo.user });
    if (user.error) return { ok: false, error: user.error };
    targetUserId = user.userId;
    userLabel = user.label;
  }
  let channelId;
  let label;
  if (deliverTo.channel) {
    const channel = await resolveSlackChannel({ messenger, query: deliverTo.channel });
    if (channel.error) return { ok: false, error: channel.error };
    channelId = channel.channelId;
    label = `${channel.label}${userLabel ? ` (mentioning ${userLabel})` : ""} in ${workspace} Slack`;
  } else {
    channelId = await openSlackDm(messenger, targetUserId);
    label = `DM to ${userLabel} in ${workspace} Slack`;
  }
  return { ok: true, platform, workspace, channelId, targetUserId, label };
}
