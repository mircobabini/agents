import { WebchatClient } from "./client.js";
import { normalizeWebchatConfig } from "./config.js";

/** Coordinator for the webchat platform: one localhost HTTP listener for the sites' servers. */
export class WebchatGatewayAdapter {
  constructor({ deployment, getEmberClient = () => null, logger = console }) {
    this.deployment = deployment;
    this.getEmberClient = getEmberClient;
    this.logger = logger;
    this.client = null;
  }

  async start() {
    const { settings, errors } = normalizeWebchatConfig(this.deployment.platforms?.webchat, { deployment: this.deployment });
    for (const error of errors) this.logger.warn?.(`[agents-gateway][webchat] ${error}`);
    if (!settings) return;
    if (!this.deployment.history?.db_path) {
      this.logger.warn?.("[agents-gateway][webchat] history.db_path is required — skipping");
      return;
    }
    const client = new WebchatClient({ deployment: this.deployment, settings, logger: this.logger, getEmberClient: this.getEmberClient });
    // A port clash must not take the other platforms down with it.
    try {
      await client.start();
      this.client = client;
    } catch (err) {
      this.logger.error?.(`[agents-gateway][webchat] failed to start: ${err.message}`);
      await client.stop().catch(() => {});
    }
  }

  async stop() {
    await this.client?.stop();
    this.client = null;
  }
}
