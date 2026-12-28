import { AndroidChannelClient } from "./client.js";
import { normalizeAndroidConfig } from "./config.js";

/**
 * Coordinator for the android platform: one localhost HTTP + SSE listener
 * serving the Android app (through a proxy that holds the shared secret).
 * Per-request logic lives in client.js; this file stays thin.
 */
export class AndroidGatewayAdapter {
  constructor({ deployment, sessionBridge = null, logger = console }) {
    this.deployment = deployment;
    this.sessionBridge = sessionBridge;
    this.logger = logger;
    this.client = null;
  }

  async start() {
    const settings = normalizeAndroidConfig(this.deployment.platforms?.android, {
      historyDbPath: this.deployment.history?.db_path,
      logger: this.logger,
    });
    if (!settings) return;
    const client = new AndroidChannelClient({ deployment: this.deployment, settings, logger: this.logger, sessionBridge: this.sessionBridge });
    // A port clash or bad data dir must not take the chat platforms down with it.
    try {
      await client.start();
      this.client = client;
    } catch (err) {
      this.logger.error?.(`[agents-gateway][android] failed to start: ${err.message}`);
      await client.stop().catch(() => {});
    }
  }

  async stop() {
    await this.client?.stop();
    this.client = null;
  }
}
