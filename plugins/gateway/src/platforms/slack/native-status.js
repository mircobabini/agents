// Slack's native agent status ("<App> is working...") for the thread a turn
// replies in, set while the turn runs and cleared when it ends.
//
// Off unless the workspace opts in (deployment.yaml or deployment.local.yaml):
//
//   acl:
//     workspaces:
//       <ws>:
//         slack_native_status: true
//
// Calls agents.sessions.setStatus through WebClient.apiCall: "processing" at
// the start, "active" at the end (Slack never clears it on its own; it times
// out after an hour). The app must be declared an agent in its Slack app
// settings. Every call is fire-and-forget: a failure (app not in agent mode,
// missing scope, unknown method, rate limit) logs once per workspace and the
// turn carries on exactly as it would with the flag off.

export const NATIVE_STATUS_METHOD = "agents.sessions.setStatus";

export function nativeStatusEnabled(deployment, workspace) {
  return deployment?.acl?.workspaces?.[workspace]?.slack_native_status === true;
}

export class SlackNativeStatus {
  constructor({ deployment, workspace, logger = console }) {
    this.deployment = deployment;
    this.workspace = workspace;
    this.logger = logger;
    this.failureLogged = false;
    this.successLogged = false;
  }

  get enabled() {
    return nativeStatusEnabled(this.deployment, this.workspace);
  }

  // Returns { ready, clear } for one turn, or null when the status is skipped.
  start({ client, channelId, threadTs, isSynced = null }) {
    if (!this.enabled || typeof client?.apiCall !== "function" || !channelId || !threadTs) return null;
    const ready = (async () => {
      if (isSynced && await skipForSync(isSynced)) return false;
      await this.call(client, channelId, threadTs, "processing");
      return true;
    })().catch((err) => {
      this.reportFailure(err);
      return false;
    });
    let cleared = null;
    const clear = () => {
      cleared ??= ready
        .then((set) => (set ? this.call(client, channelId, threadTs, "active") : undefined))
        .catch((err) => this.reportFailure(err));
      return cleared;
    };
    return { ready, clear };
  }

  async call(client, channelId, threadTs, status) {
    const response = await client.apiCall(NATIVE_STATUS_METHOD, { channel_id: channelId, thread_ts: threadTs, status });
    if (response && response.ok === false) {
      throw Object.assign(new Error(response.error || "not ok"), { data: response });
    }
    if (!this.successLogged) {
      this.successLogged = true;
      this.logger.log?.(`[agents-gateway] Slack native status working ws=${this.workspace}`);
    }
  }

  reportFailure(err) {
    if (this.failureLogged) return;
    this.failureLogged = true;
    const code = err?.data?.error || err?.code || err?.message || "unknown";
    const needed = err?.data?.needed ? ` needed=${err.data.needed}` : "";
    this.logger.warn?.(`[agents-gateway] Slack native status unavailable ws=${this.workspace} error=${code}${needed}; replies continue without it (logged once)`);
  }
}

// A bridge lookup failure skips the status rather than risk a synced thread.
async function skipForSync(isSynced) {
  try {
    return Boolean(await isSynced());
  } catch {
    return true;
  }
}
