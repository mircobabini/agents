// Model-callable session tools. Only built for canonical admins inside a Slack
// DM, or an Android app thread when live_sessions.android is on, on a gateway
// whose live-session runtime is local; every call re-verifies identity
// server-side and runs through the same ingress path as `!session`.
export const SESSION_TOOL_NAMES = ["list_terminal_sessions", "connect_terminal_session", "send_to_terminal_session", "detach_terminal_session", "spawn_terminal_session"];

export function sessionToolsEligible(context, sessionBridge) {
  if (context?.platform === "android") {
    return Boolean(sessionBridge?.androidToolsAvailable)
      && context?.isDM === true
      && context?.permissionLevel === "admin"
      && typeof context?.userId === "string"
      && typeof context?.threadId === "string";
  }
  return Boolean(sessionBridge?.toolsAvailable)
    && context?.platform === "slack"
    && context?.isDM === true
    && !context?.replyingAs // a delegated Slack identity's DM is not the bot's admin DM
    && context?.permissionLevel === "admin"
    && typeof context?.userId === "string"
    && typeof context?.channelId === "string";
}

function thread(context) {
  if (context.platform === "android") return { platform: "android", workspace: context.workspace, userId: context.userId, channelId: context.channelId, threadTs: context.threadId };
  return { workspace: context.workspace, userId: context.userId, channelId: context.channelId, threadTs: context.bridgeThreadTs ?? context.messageTs ?? null };
}

function failure(error) {
  return { ok: false, error: error?.message || "Session action failed" };
}

export function buildSessionTools({ tool, z, context, sessionBridge }) {
  if (!sessionToolsEligible(context, sessionBridge)) return {};
  const target = thread(context);
  const tools = {
    list_terminal_sessions: tool({
      description: "List live terminal sessions (Claude Code, Codex, Pi) running on this gateway's host that can be synced to this thread. Pass the user's description as query to rank likely matches. Always list before connecting; never invent a handle.",
      inputSchema: z.object({
        query: z.string().max(300).optional().describe("Free-text description of the session the user means, e.g. 'the claude session about the affiliates PR'."),
      }),
      execute: async ({ query }) => {
        try {
          const sessions = await sessionBridge.listSessions({ ...target, query: query ?? null });
          if (!sessions.length) return { ok: true, sessions: [], message: "No eligible live sessions were found on this host. Offer to spawn a new one." };
          return { ok: true, sessions, message: `${sessions.length} live session(s). Confirm the match with the user before connecting when the top score is below 0.5 or several sessions tie.` };
        } catch (error) { return failure(error); }
      },
    }),
    connect_terminal_session: tool({
      description: "Connect (sync) this thread to a live terminal session by handle from list_terminal_sessions. After connecting, the user's plain replies in this thread go to the terminal and its output posts back here.",
      inputSchema: z.object({ handle: z.string().min(1).max(64).describe("Session handle from list_terminal_sessions.") }),
      execute: async ({ handle }) => {
        try { return { ok: true, ...(await sessionBridge.connectSession({ ...target, handle })) }; }
        catch (error) { return failure(error); }
      },
    }),
    send_to_terminal_session: tool({
      description: "Send text to the terminal session connected to this thread. Use only when the user explicitly asks you to relay or type something into the session; ordinary replies in a connected thread already forward automatically.",
      inputSchema: z.object({
        text: z.string().min(1).max(32000).describe("Text to submit to the terminal session."),
        delivery: z.enum(["steer", "queue"]).optional().describe("steer interrupts the current turn (default); queue waits for it to finish."),
      }),
      execute: async ({ text, delivery = "steer" }) => {
        try { return { ok: true, ...(await sessionBridge.sendToSession({ ...target, text, delivery })) }; }
        catch (error) { return failure(error); }
      },
    }),
    detach_terminal_session: tool({
      description: "Disconnect this thread from its terminal session. The terminal keeps running.",
      inputSchema: z.object({}),
      execute: async () => {
        try { return { ok: true, ...(await sessionBridge.detachSession(target)) }; }
        catch (error) { return failure(error); }
      },
    }),
  };
  if (sessionBridge.spawnEnabled) {
    tools.spawn_terminal_session = tool({
      description: "Start a new interactive terminal session (claude, codex, or pi) in a new Herdr tab on this host, optionally with a specific model and working directory, and optionally connect this thread to it. Use when no listed session fits.",
      inputSchema: z.object({
        kind: z.enum(["claude", "codex", "pi"]).describe("Which agent to start."),
        model: z.string().max(80).optional().describe("Model id passed to the agent (claude --model, codex -m, pi --model). Omit for the agent's default."),
        cwd: z.string().max(512).optional().describe("Absolute working directory. Omit for the configured default."),
        label: z.string().max(60).optional().describe("Tab label."),
        connect: z.boolean().optional().describe("Connect this thread to the new session once it is discoverable (default true)."),
      }),
      execute: async ({ kind, model, cwd, label, connect = true }) => {
        try {
          const result = await sessionBridge.spawnSession({ ...target, kind, model: model ?? null, cwd: cwd ?? null, label: label ?? null, connect });
          const note = result.discovered
            ? (connect ? "Started and connected to this thread." : "Started; use connect_terminal_session with the handle.")
            : "Started, but it is not discoverable yet (Claude appears after its first prompt; Pi needs the synced-thread extension). Ask the user to send one message in the terminal, then list again.";
          return { ok: true, ...result, message: note };
        } catch (error) { return failure(error); }
      },
    });
  }
  return tools;
}
