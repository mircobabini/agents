export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startScheduler } = await import("./lib/scheduler/engine");
    startScheduler();
    const { startJobsEngine } = await import("./lib/jobs/engine");
    startJobsEngine();
    // Session connection keys whose pane ended while the app was down, or that are past their age.
    try {
      const { sweepConnectionKeys } = await import("./lib/sessions/connection-proxy");
      const swept = sweepConnectionKeys();
      if (swept) console.log(`[connection-proxy] swept ${swept} stale session key(s)`);
    } catch (err) { console.warn("[connection-proxy] key sweep failed:", err instanceof Error ? err.message : err); }
    const { ensurePushWatcher } = await import("./lib/push/watcher");
    try { ensurePushWatcher(); } catch (err) { console.warn("[push] watcher did not start:", err instanceof Error ? err.message : err); }
  }
}
