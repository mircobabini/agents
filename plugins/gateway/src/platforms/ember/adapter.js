import { EmberClient } from "./client.js";
import { normalizeEmberConfig } from "./config.js";

/**
 * Coordinator for the ember platform: one localhost HTTP listener receiving
 * Ember bot webhooks (through a public HTTPS proxy). Per-delivery logic lives
 * in client.js; this file stays thin.
 */
export class EmberGatewayAdapter {
  constructor({ deployment, logger = console }) {
    this.deployment = deployment;
    this.logger = logger;
    this.client = null;
  }

  async start() {
    const settings = normalizeEmberConfig(this.deployment.platforms?.ember, { logger: this.logger, deployment: this.deployment });
    if (!settings) return;
    const client = new EmberClient({ deployment: this.deployment, settings, logger: this.logger });
    // A port clash must not take the chat platforms down with it.
    try {
      await client.start();
      this.client = client;
    } catch (err) {
      this.logger.error?.(`[agents-gateway][ember] failed to start: ${err.message}`);
      await client.stop().catch(() => {});
    }
  }

  async stop() {
    await this.client?.stop();
    this.client = null;
  }
}
