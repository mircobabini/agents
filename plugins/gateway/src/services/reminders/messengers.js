/**
 * Registry of live, Slack-shaped messenger clients so background services
 * (the reminder scheduler) can post messages outside a turn. Platform adapters
 * register on start and unregister on stop.
 *
 * Keys: `slack:<workspace>` (one Bolt client per workspace) and `discord:*`
 * (one Discord messenger covers every guild + DM).
 *
 * Fallback messengers come from deployment tool plugins (a plugin module's
 * `messengers` export) for workspaces this process doesn't serve; a live
 * platform client always wins over a fallback for the same key.
 */

const messengers = new Map();
const fallbacks = new Map();

function key(platform, workspace) {
  return `${platform}:${workspace || "*"}`;
}

export function registerMessenger(platform, workspace, client) {
  if (!client) return;
  messengers.set(key(platform, workspace), client);
}

export function unregisterMessenger(platform, workspace) {
  messengers.delete(key(platform, workspace));
}

export function registerFallbackMessenger(platform, workspace, client) {
  if (!client) return;
  fallbacks.set(key(platform, workspace), client);
}

export function clearFallbackMessengers() {
  fallbacks.clear();
}

export function getMessenger(platform, workspace) {
  return messengers.get(key(platform, workspace))
    || messengers.get(key(platform, "*"))
    || fallbacks.get(key(platform, workspace))
    || null;
}

/** Registered `platform:workspace` keys (live + fallback), for tool descriptions. */
export function listMessengerKeys() {
  return [...new Set([...messengers.keys(), ...fallbacks.keys()])].sort();
}
