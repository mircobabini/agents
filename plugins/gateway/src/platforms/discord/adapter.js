import { DiscordClient } from "./client.js";
import { normalizeDiscordConfig, getSharedDiscordSettings } from "./config.js";

/**
 * Coordinator for the Discord platform. Unlike Slack (one client per
 * workspace token), Discord serves every guild the bot is in plus DMs over a
 * single gateway connection, so there is exactly one DiscordClient per bot
 * token. Kept array-shaped to match the SlackGatewayAdapter contract and leave
 * room for multiple bot identities later.
 *
 * Per-connection logic lives in client.js. This file stays thin.
 */
export class DiscordGatewayAdapter {
  constructor({ deployment, logger = console }) {
    this.deployment = deployment;
    this.logger = logger;
    this.clients = [];
  }

  async start() {
    const discordConfig = this.deployment.platforms?.discord;
    if (!discordConfig?.enabled) return;

    const { botToken, adminId, botWhitelist, guildAllowlist } = normalizeDiscordConfig(discordConfig);
    const sharedSettings = getSharedDiscordSettings(discordConfig);

    if (!botToken) {
      throw new Error("Discord platform enabled but no bot_token configured (set DISCORD_BOT_TOKEN)");
    }

    this.clients = [new DiscordClient({
      deployment: this.deployment,
      botToken,
      adminId,
      botWhitelist,
      guildAllowlist,
      sharedSettings,
      logger: this.logger,
    })];

    await Promise.all(this.clients.map((client) => client.start()));
    this.logger.log(`[agents-gateway] Discord coordinator started (${this.clients.length} connection)`);
  }

  async stop() {
    await Promise.all(this.clients.map((client) => client.stop()));
    this.clients = [];
  }
}
