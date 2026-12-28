/**
 * One call in flight at a time. A call made meanwhile is folded into a single
 * trailing run (with the latest fn) once the current one settles, so a burst of
 * triggers costs at most two fetches and the last trigger is never dropped.
 * A call is aborted after timeoutMs, and one older than that is replaced
 * instead of waited on, so a hung request can't block later ones.
 */
export function createSingleFlight(opts: { timeoutMs?: number; now?: () => number } = {}) {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const now = opts.now ?? Date.now;
  let inFlight: { abort: AbortController; startedAt: number } | null = null;
  let trailing: ((signal: AbortSignal) => Promise<unknown>) | null = null;
  let gen = 0;

  const run = (fn: (signal: AbortSignal) => Promise<unknown>): void => {
    if (inFlight) {
      const stale = timeoutMs > 0 && now() - inFlight.startedAt >= timeoutMs;
      if (!stale) { trailing = fn; return; }
      // The new call is the latest trigger, so it replaces both the stale call and any trailing one.
      inFlight.abort.abort();
      gen += 1;
      trailing = null;
    }
    const myGen = gen;
    const abort = new AbortController();
    inFlight = { abort, startedAt: now() };
    const timer = timeoutMs > 0 ? setTimeout(() => abort.abort(), timeoutMs) : null;
    void Promise.resolve()
      .then(() => fn(abort.signal))
      .catch(() => {})
      .finally(() => {
        if (timer) clearTimeout(timer);
        if (myGen !== gen) return;
        inFlight = null;
        const next = trailing;
        trailing = null;
        if (next) run(next);
      });
  };

  /** Abort any in-flight call and forget the trailing one (thread switch, unmount). */
  const reset = (): void => {
    gen += 1;
    inFlight?.abort.abort();
    inFlight = null;
    trailing = null;
  };

  return { run, reset, busy: () => inFlight !== null };
}
