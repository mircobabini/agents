import { defaultEnabled } from "../shared-config.js";

/**
 * Normalize the Slack platform config into a uniform list of workspace entries.
 *
 * Two shapes accepted:
 *
 *   New:
 *     platforms:
 *       slack:
 *         workspaces:
 *           - id: <workspace_a>
 *             bot_token: ${WORKSPACE_A_SLACK_BOT_TOKEN}
 *             app_token: ${WORKSPACE_A_SLACK_APP_TOKEN}
 *           - id: <workspace_b>
 *             bot_token_env: WORKSPACE_B_SLACK_BOT_TOKEN  # also accepted
 *             app_token_env: WORKSPACE_B_SLACK_APP_TOKEN
 *             user_identities:                            # optional, see below
 *               - token_env: WORKSPACE_B_HELPER_USER_TOKEN
 *                 name: Helper
 *
 *   Legacy:
 *     platforms:
 *       slack:
 *         workspace: <workspace_id>
 *         bot_token_env: SLACK_BOT_TOKEN_ENV
 *         app_token_env: SLACK_APP_TOKEN_ENV
 *
 * `user_identities` (per workspace entry, or top-level in the legacy shape):
 * Slack *user* tokens of this same app, installed by accounts the assistant
 * also speaks as. A direct message to one of those accounts, or a channel
 * message that mentions it (and not the bot), becomes a turn answered with that
 * account's token. Needs the user scopes `chat:write` and `im:history` and the
 * user event `message.im` on the app; channel mentions also need
 * `channels:history` / `groups:history` and the account in the channel (the
 * message reaches the app through the bot, or through the user events
 * `message.channels` / `message.groups`); `reactions:write`,
 * `files:read` and `files:write` are optional (the "eyes" reaction, attachments
 * and uploads in those DMs degrade quietly without them).
 *
 * Output: array of { id, bot_token, app_token, user_identities }. Tokens are
 * already resolved (either via direct ${VAR} interpolation, via *_env name
 * lookup, or both). Identities without a resolvable token are dropped.
 */
export function normalizeSlackWorkspaces(slackConfig) {
  if (!slackConfig) return [];

  const list = Array.isArray(slackConfig.workspaces) && slackConfig.workspaces.length > 0
    ? slackConfig.workspaces
    : [{
        id: slackConfig.workspace || "default",
        bot_token: slackConfig.bot_token,
        app_token: slackConfig.app_token,
        bot_token_env: slackConfig.bot_token_env || "SLACK_BOT_TOKEN",
        app_token_env: slackConfig.app_token_env || "SLACK_APP_TOKEN",
        user_identities: slackConfig.user_identities,
      }];

  return list.map((entry) => {
    const id = entry.id || entry.workspace || "default";
    const bot_token = entry.bot_token || (entry.bot_token_env ? process.env[entry.bot_token_env] : undefined);
    const app_token = entry.app_token || (entry.app_token_env ? process.env[entry.app_token_env] : undefined);
    return { id, bot_token, app_token, user_identities: normalizeUserIdentities(entry.user_identities) };
  });
}

function normalizeUserIdentities(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const token = String(entry.token || (entry.token_env ? process.env[entry.token_env] : "") || "").trim();
      if (!token) return null;
      return { token, name: entry.name ? String(entry.name) : "" };
    })
    .filter(Boolean);
}

/**
 * Top-level Slack settings that apply to every workspace (mention rules,
 * socket mode, DM behavior, thread reply behavior). Pulled from the platform
 * config rather than per-workspace so they stay consistent.
 */
export function getSharedSlackSettings(slackConfig) {
  if (!slackConfig) return {};
  return {
    socket_mode: defaultEnabled(slackConfig.socket_mode),
    mention_required_in_channels: defaultEnabled(slackConfig.mention_required_in_channels),
    respond_in_dms: defaultEnabled(slackConfig.respond_in_dms),
    dm_admin_notify: defaultEnabled(slackConfig.dm_admin_notify),
    dm_refused_notify: defaultEnabled(slackConfig.dm_refused_notify),
    thread_replies: defaultEnabled(slackConfig.thread_replies),
  };
}
