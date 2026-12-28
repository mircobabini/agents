import { WalkieGatewayAdapter } from "../platforms/walkie/adapter.js";
import { loadDeploymentConfig } from "../config/load-config.js";

/**
 * Runtime enable/disable for the walkie platform without restarting the
 * gateway process. Holds the live adapter reference and serializes toggles so
 * overlapping flips can't leave half-started clients. Slack/Discord are
 * untouched — this only owns walkie.
 *
 * Teardown is already respawn-safe in WalkieChannelClient (the `stopping` flag
 * gates the close-handler restart), so disable is a clean SIGTERM with no
 * orphan watchers. Enable re-reads the deployment config so freshly-edited
 * channels/secrets take effect — the whole point of avoiding a restart.
 *
 * The shared `walkie-sh` daemon is intentionally left parked on disable: it's
 * an idle singleton other CLI calls may use, and re-enable reattaches to it.
 */
export function createPlatformControl({ deployment, deploymentId, logger = console }) {
  let walkieAdapter = null;
  let walkieRunning = false;
  let inFlight = Promise.resolve();

  function walkieConfigured() {
    return Boolean(deployment.platforms?.walkie?.enabled);
  }

  async function enableWalkie() {
    if (walkieRunning) return;
    // Reload config so a config edit since boot lands without a full restart.
    try {
      const fresh = loadDeploymentConfig(deploymentId);
      if (fresh?.platforms?.walkie) deployment.platforms.walkie = fresh.platforms.walkie;
    } catch (err) {
      logger.warn?.(`[gateway][walkie] config reload failed on enable, using in-memory config: ${err.message}`);
    }
    if (!deployment.platforms?.walkie?.enabled) {
      logger.log?.("[gateway][walkie] enable requested but config has walkie disabled — staying down");
      return;
    }
    walkieAdapter = new WalkieGatewayAdapter({ deployment, logger });
    await walkieAdapter.start();
    walkieRunning = true;
  }

  async function disableWalkie() {
    if (!walkieRunning) return;
    await walkieAdapter?.stop();
    walkieAdapter = null;
    walkieRunning = false;
    logger.log?.("[gateway][walkie] disabled (watchers down; shared daemon left parked)");
  }

  function setWalkieEnabled(on) {
    inFlight = inFlight
      .then(() => (on ? enableWalkie() : disableWalkie()))
      .catch((err) => {
        logger.error?.(`[gateway][walkie] toggle to ${on ? "on" : "off"} failed: ${err.message}`);
      });
    return inFlight;
  }

  return {
    setWalkieEnabled,
    settled: () => inFlight,
    isWalkieRunning: () => walkieRunning,
    walkieConfigured,
  };
}
