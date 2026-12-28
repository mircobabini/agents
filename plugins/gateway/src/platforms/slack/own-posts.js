// Remembers the ts of messages this gateway posted so their Slack echo events
// are not stored a second time as self-posts.
const DEFAULT_TTL_MS = 10 * 60 * 1000;

export function createOwnPostTracker({ ttlMs = DEFAULT_TTL_MS, now = Date.now } = {}) {
  const posted = new Map();
  const prune = () => {
    const cutoff = now() - ttlMs;
    for (const [ts, at] of posted) {
      if (at < cutoff) posted.delete(ts);
    }
  };
  return {
    remember(ts) {
      if (typeof ts !== "string" || !ts) return;
      prune();
      posted.set(ts, now());
    },
    // Slack never reuses a ts within a channel, so an entry stays until the ttl
    // and a redelivered echo is still recognized.
    has(ts) {
      return posted.has(ts);
    },
    get size() {
      return posted.size;
    },
  };
}
