import { defaultEnabled } from "../shared-config.js";

/**
 * Normalize the Discord platform config.
 *
 * Discord differs from Slack: one bot token serves every guild the bot is in
 * plus DMs over a single gateway connection, so there is no per-workspace
 * token list. The "workspace" the runtime sees is the guild id (or "dm").
 *
 *   platforms:
 *     discord:
 *       enabled: true
 *       bot_token: ${DISCORD_BOT_TOKEN}
 *       admin_id: ${DISCORD_ADMIN_ID}
 *       bot_whitelist: ${DISCORD_BOT_WHITELIST:-}   # comma-separated bot ids
 *       guild_allowlist: []                          # empty = all guilds
 *       mention_required_in_channels: true
 *       respond_in_dms: true
 *       thread_replies: true
 *       auto_thread_on_mention: true
 *       memory_emojis: [bookmark, memo, floppy_disk, pushpin, brain]
 *
 * Output of normalizeDiscordConfig: { botToken, adminId, botWhitelist[],
 * guildAllowlist[] }. Tokens are already resolved by the env-expansion pass in
 * load-config; the *_env fallbacks mirror the Slack normalizer.
 */
export function normalizeDiscordConfig(discordConfig) {
  if (!discordConfig) return { botToken: undefined, adminId: undefined, botWhitelist: [], guildAllowlist: [] };

  const botToken = discordConfig.bot_token
    || (discordConfig.bot_token_env ? process.env[discordConfig.bot_token_env] : process.env.DISCORD_BOT_TOKEN);
  const adminId = discordConfig.admin_id
    || (discordConfig.admin_id_env ? process.env[discordConfig.admin_id_env] : process.env.DISCORD_ADMIN_ID);

  return {
    botToken,
    adminId,
    botWhitelist: parseIdList(discordConfig.bot_whitelist),
    guildAllowlist: parseIdList(discordConfig.guild_allowlist),
  };
}

function parseIdList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === "string") return value.split(",").map((v) => v.trim()).filter(Boolean);
  return [];
}

const DEFAULT_MEMORY_EMOJIS = ["bookmark", "memo", "floppy_disk", "pushpin", "brain"];

/**
 * Top-level Discord behavior settings that apply across guilds + DMs.
 */
export function getSharedDiscordSettings(discordConfig) {
  if (!discordConfig) return {};
  const summarize = discordConfig.auto_summarize || {};
  return {
    mention_required_in_channels: defaultEnabled(discordConfig.mention_required_in_channels),
    respond_in_dms: defaultEnabled(discordConfig.respond_in_dms),
    dm_admin_notify: defaultEnabled(discordConfig.dm_admin_notify),
    // "repost" (default): the final reply is sent as a fresh message and the
    // progress placeholder is deleted — clean message, no "(edited)" marker.
    // "edit": keep the placeholder and edit it into the final reply.
    final_delivery: discordConfig.final_delivery === "edit" ? "edit" : "repost",
    thread_replies: defaultEnabled(discordConfig.thread_replies),
    auto_thread_on_mention: defaultEnabled(discordConfig.auto_thread_on_mention),
    memory_emojis: Array.isArray(discordConfig.memory_emojis) && discordConfig.memory_emojis.length
      ? discordConfig.memory_emojis
      : DEFAULT_MEMORY_EMOJIS,
    auto_summarize: {
      enabled: summarize.enabled === true,
      idle_minutes: Number(summarize.idle_minutes) || 30,
      min_messages: Number(summarize.min_messages) || 6,
    },
  };
}
