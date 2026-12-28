import { countTotalActiveJobs, countUserActiveJobs } from "./registry.js";

/**
 * Skill-aware readers over the existing acl.js merge result.
 * No new merge logic — resolveAcl() already handles defaults → permission_levels → profiles.
 *
 * Schema added under acl.{defaults,permission_levels.*,profiles.*}.skills:
 *   enabled: bool
 *   allowed: ["skill-name", ...] or ["*"]
 *   concurrency_limit: number
 *   auto_run_combos: [{ skill, channels: [channelId, "__dm__", or "*"] }]
 *   auto_run_blocked_channels: [channelId]
 */

export function isSkillAllowed(skillName, acl) {
  if (!acl?.skills?.enabled) return false;
  const allowed = acl.skills.allowed || [];
  if (allowed.includes("*")) return true;
  return allowed.includes(skillName);
}

export function getConcurrencyLimit(acl) {
  return Number(acl?.skills?.concurrency_limit ?? 0);
}

export function getAutoRunCombos(acl) {
  return Array.isArray(acl?.skills?.auto_run_combos) ? acl.skills.auto_run_combos : [];
}

export function getAutoRunBlockedChannels(acl) {
  return Array.isArray(acl?.skills?.auto_run_blocked_channels)
    ? acl.skills.auto_run_blocked_channels
    : [];
}

export function isAutoRunCombo({ acl, skillName, channelId, isDM }) {
  const blocked = getAutoRunBlockedChannels(acl);
  if (channelId && blocked.includes(channelId)) return false;
  for (const combo of getAutoRunCombos(acl)) {
    if (combo.skill !== skillName) continue;
    const channels = combo.channels || [];
    if (channels.includes("*")) return true;
    if (isDM && channels.includes("__dm__")) return true;
    if (channelId && channels.includes(channelId)) return true;
  }
  return false;
}

/**
 * Composite check: ACL allow + per-user concurrency + global concurrency.
 * Returns { ok: true } on green light, or { ok: false, reason, message } on deny.
 *   reason: 'not_allowed' | 'user_limit' | 'global_limit'
 *   message: user-facing string for bang commands; empty string for ambient (silent fall-through)
 */
export function canRunSkill({ acl, deployment, skillName, userId, isAmbient = false }) {
  if (!isSkillAllowed(skillName, acl)) {
    return {
      ok: false,
      reason: "not_allowed",
      message: isAmbient ? "" : `You don't have access to \`${skillName}\`.`,
    };
  }

  const userLimit = getConcurrencyLimit(acl);
  const userActive = countUserActiveJobs(userId);
  if (userLimit > 0 && userActive >= userLimit) {
    return {
      ok: false,
      reason: "user_limit",
      message: `You have ${userActive}/${userLimit} workflow slots in use. Wait for one to finish.`,
    };
  }

  const globalMax = Number(deployment?.skills?.global_max ?? 8);
  const totalActive = countTotalActiveJobs();
  if (totalActive >= globalMax) {
    return {
      ok: false,
      reason: "global_limit",
      message: `Too many skills running right now (${totalActive}/${globalMax}). Try again in a moment.`,
    };
  }

  return { ok: true };
}
