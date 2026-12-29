// Coalesced, non-blocking edits of a Slack progress message.
//
// Every tool event used to await its own chat.update on the same message. A turn
// with hundreds of tool calls then hit Slack's rate limit, and the shared
// WebClient paused its whole request queue on each 429, which blocked replies
// to every other conversation of the workspace. This updater keeps at most one
// edit in flight, sends at most one per `minIntervalMs`, and always sends the
// latest text (intermediate states are dropped). Callers never wait on it.

export function createProgressUpdater({
  send,
  minIntervalMs = 1000,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let pendingText = null;
  let inFlight = null;
  let timer = null;
  let lastSentAt = -Infinity;
  let closed = false;

  const flush = () => {
    timer = null;
    if (closed || pendingText === null || inFlight) return;
    const text = pendingText;
    pendingText = null;
    lastSentAt = now();
    inFlight = Promise.resolve()
      .then(() => send(text))
      .catch(() => {
        // Progress display is best-effort.
      })
      .finally(() => {
        inFlight = null;
        if (pendingText !== null && !closed) arm();
      });
  };

  function arm() {
    if (timer || closed || inFlight) return;
    const wait = Math.max(0, lastSentAt + minIntervalMs - now());
    timer = setTimer(flush, wait);
  }

  const cancelPending = async () => {
    pendingText = null;
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
    while (inFlight) await inFlight;
  };

  return {
    update(text) {
      if (closed) return;
      pendingText = text;
      arm();
    },
    // Drop queued text and wait for the edit in flight, but keep accepting
    // updates (the progress message is about to be reused or replaced).
    settle: cancelPending,
    // Same as settle, and ignore every later update: the progress message is
    // about to become the final reply and must not be overwritten.
    async close() {
      closed = true;
      await cancelPending();
    },
  };
}
