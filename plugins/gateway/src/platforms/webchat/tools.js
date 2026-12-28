const ACTIONS = ["setLimit", "block", "unblock", "endChat", "handback", "status"];

/** Staff tools exist only in a webchat staff command turn the webchat platform built. */
export function webchatStaffToolsEligible(context) {
  const staff = context?.webchatStaff;
  return context?.platform === "webchat"
    && context?.webchatRole === "staff"
    && Boolean(staff?.chatId)
    && ACTIONS.every((name) => typeof staff.actions?.[name] === "function");
}

export const WEBCHAT_STAFF_TOOL_NAMES = ["webchat_set_limit", "webchat_block", "webchat_unblock", "webchat_end_chat", "webchat_handback", "webchat_status"];

/** Turn-scoped staff tools for the site chat whose Ember thread the command came from. */
export function buildWebchatStaffTools({ tool, z, context }) {
  if (!webchatStaffToolsEligible(context)) return {};
  const { actions, loggedIn } = context.webchatStaff;
  const defaultScope = loggedIn ? "user" : "ip";
  const run = (fn) => async (args) => {
    try {
      return await fn(args || {});
    } catch (err) {
      return { ok: false, error: err.message };
    }
  };
  return {
    webchat_set_limit: tool({
      description: `Set a temporary message limit for this site chat's visitor. scope "ip" (their IP, IPv6 per /64), "user" (their site account), or "chat" (this chat's visitor-message cap). Defaults to "${defaultScope}".`,
      inputSchema: z.object({
        scope: z.enum(["ip", "user", "chat"]).optional(),
        messages_per_day: z.number().int().min(1).max(10000),
        hours: z.number().positive().max(24 * 365).optional().describe("How long the override lasts (default 24)."),
      }),
      execute: run(({ scope = defaultScope, messages_per_day, hours = 24 }) => actions.setLimit({ scope, messagesPerDay: messages_per_day, hours })),
    }),
    webchat_block: tool({
      description: `Block this site chat's visitor from chatting and searching. scope "ip" or "user" (default "${defaultScope}"). hours null blocks until unblocked.`,
      inputSchema: z.object({
        scope: z.enum(["ip", "user"]).optional(),
        hours: z.number().positive().max(24 * 365).nullable().optional(),
        reason: z.string().max(300).optional(),
      }),
      execute: run(({ scope = defaultScope, hours = null, reason = "" }) => actions.block({ scope, hours: hours || null, reason })),
    }),
    webchat_unblock: tool({
      description: `Lift blocks on this site chat's visitor. scope "ip" or "user" (default "${defaultScope}").`,
      inputSchema: z.object({ scope: z.enum(["ip", "user"]).optional() }),
      execute: run(({ scope = defaultScope }) => actions.unblock({ scope })),
    }),
    webchat_end_chat: tool({
      description: "End this site chat. An optional goodbye message is shown to the visitor first; the visitor can start a new chat.",
      inputSchema: z.object({ message: z.string().max(1000).optional() }),
      execute: run(({ message = "" }) => actions.endChat({ message })),
    }),
    webchat_handback: tool({
      description: "Hand this site chat back to the assistant: status returns to open and the assistant answers the visitor's next messages again.",
      inputSchema: z.object({}),
      execute: run(() => actions.handback()),
    }),
    webchat_status: tool({
      description: "Show this site chat's status, the visitor's usage and limits, overrides and blocks for their IP/user, and the global turn count.",
      inputSchema: z.object({}),
      execute: run(() => actions.status()),
    }),
  };
}
