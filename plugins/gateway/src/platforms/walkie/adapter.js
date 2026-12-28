import { WalkieChannelClient } from "./channel-client.js";
import { normalizeWalkieConfig, getWalkieSharedSettings } from "./config.js";
import { ensureWalkieDaemon } from "./helpers.js";
import { WalkieSlackRelay } from "./slack-relay.js";

/**
 * Coordinator for the walkie platform. Reads platforms.walkie from the
 * deployment config, constructs one WalkieChannelClient per enabled channel
 * with a resolvable secret, and starts them in parallel. Per-channel logic
 * lives in channel-client.js. This file is intentionally thin so adding a
 * Discord or other platform follows the same coordinator shape.
 */
export class WalkieGatewayAdapter {
  constructor({ deployment, logger = console }) {
    this.deployment = deployment;
    this.logger = logger;
    this.clients = [];
  }

  async start() {
    const walkieConfig = this.deployment.platforms?.walkie;
    if (!walkieConfig?.enabled) return;

    const normalized = normalizeWalkieConfig(walkieConfig, this.logger);
    if (!normalized || normalized.channels.length === 0) {
      this.logger.warn?.("[agents-gateway][walkie] platform enabled but no usable channels — skipping");
      return;
    }

    const sharedSettings = getWalkieSharedSettings(walkieConfig);

    // Pre-start a single shared daemon BEFORE spawning watch children. Each
    // `walkie watch` child would otherwise race to auto-spawn its own daemon
    // (and unlink the socket doing so), leaving multiple daemons that fragment
    // channel delivery. With one daemon already up, every child attaches to it.
    const daemonReady = await ensureWalkieDaemon({ bin: normalized.bin });
    if (!daemonReady) {
      this.logger.warn?.("[agents-gateway][walkie] could not pre-start shared daemon; watch children may spawn duplicates");
    }

    // Optional Slack relay — shared across channels. No-op unless configured.
    this.relay = new WalkieSlackRelay({ deployment: this.deployment, relayConfig: normalized.relay, logger: this.logger });
    await this.relay.init();

    this.clients = normalized.channels.map((channel) => new WalkieChannelClient({
      deployment: this.deployment,
      bin: normalized.bin,
      channel,
      sharedSettings,
      relay: this.relay,
      logger: this.logger,
    }));

    await Promise.all(this.clients.map((client) => client.start()));
    this.logger.log(`[agents-gateway] Walkie coordinator started for ${this.clients.length} channel(s): ${normalized.channels.map((c) => c.id).join(", ")}`);
  }

  async stop() {
    await Promise.all(this.clients.map((client) => client.stop()));
    this.clients = [];
  }
}
