import { ActivityRelay } from "../relay.js";
import { XClient } from "./client.js";
import { normalizeXConfig } from "./config.js";

/**
 * Coordinator for the X (Twitter) platform: polls `@mentions` on an
 * authenticated X account and posts thread replies through `handleTurn`.
 */
export class XGatewayAdapter {
  constructor({ deployment, logger = console }) {
    this.deployment = deployment;
    this.logger = logger;
    this.client = null;
    this.relay = null;
  }

  async start() {
    const settings = normalizeXConfig(this.deployment.platforms?.x, { logger: this.logger });
    if (!settings) return;
    this.relay = new ActivityRelay({
      deployment: this.deployment,
      relayConfig: settings.relay,
      sourceLabel: "x",
      inboundIcon: "𝕏",
      outboundIcon: "↩️",
      logger: this.logger,
    });
    await this.relay.init();
    const client = new XClient({
      deployment: this.deployment,
      settings,
      relay: this.relay,
      logger: this.logger,
    });
    try {
      await client.start();
      this.client = client;
      this.deployment.__xClient = client;
    } catch (err) {
      this.logger.error?.(`[agents-gateway][x] failed to start: ${err.message}`);
      await client.stop().catch(() => {});
    }
  }

  async stop() {
    if (this.deployment.__xClient === this.client) {
      this.deployment.__xClient = null;
    }
    await this.client?.stop();
    this.client = null;
  }
}
