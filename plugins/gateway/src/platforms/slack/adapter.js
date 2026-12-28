import { SlackWorkspaceClient } from "./workspace-client.js";
import { normalizeSlackWorkspaces, getSharedSlackSettings } from "./config.js";

/**
 * Coordinator for one or more Slack workspaces. Reads
 * platforms.slack.workspaces (or legacy single-workspace fields) from the
 * deployment config, constructs one SlackWorkspaceClient per entry, and
 * starts them in parallel.
 *
 * Per-workspace logic lives in workspace-client.js. This file is intentionally
 * thin so adding a second platform (Discord, etc.) follows the same coordinator
 * shape.
 */
export class SlackGatewayAdapter {
  constructor({ deployment, sessionBridge = null, logger = console }) {
    this.deployment = deployment;
    this.sessionBridge = sessionBridge;
    this.logger = logger;
    this.clients = [];
  }

  async start() {
    const slackConfig = this.deployment.platforms?.slack;
    if (!slackConfig?.enabled) return;

    const allWorkspaces = normalizeSlackWorkspaces(slackConfig);
    const sharedSettings = getSharedSlackSettings(slackConfig);

    if (allWorkspaces.length === 0) {
      throw new Error("Slack platform enabled but no workspaces configured");
    }

    const workspaces = allWorkspaces.filter((ws) => {
      if (!ws.bot_token || !ws.app_token) {
        this.logger.warn(`[agents-gateway] Skipping Slack workspace "${ws.id}" — missing bot_token or app_token`);
        return false;
      }
      return true;
    });

    if (workspaces.length === 0) {
      throw new Error("Slack platform enabled but no workspace has tokens configured");
    }

    this.clients = workspaces.map((ws) => new SlackWorkspaceClient({
      deployment: this.deployment,
      workspace: ws.id,
      botToken: ws.bot_token,
      appToken: ws.app_token,
      userIdentities: ws.user_identities,
      sharedSettings,
      sessionBridge: this.sessionBridge,
      logger: this.logger,
    }));

    await Promise.all(this.clients.map((client) => client.start()));
    this.logger.log(`[agents-gateway] Slack coordinator started for ${this.clients.length} workspace(s): ${workspaces.map((ws) => ws.id).join(", ")}`);
  }

  async stop() {
    await Promise.all(this.clients.map((client) => client.stop()));
    this.clients = [];
  }
}
