// Per-turn ceiling on tool executions.
//
// `max_tool_steps` limits model steps, but one step can ask for hundreds of
// calls at once (a wide fan-out, or a degenerate output that repeats a batch
// with small variations, which the repeat guard does not catch).

/** `acl.loop.max_tool_calls`; unset, invalid or 0 means no limit. */
export function resolveToolCallBudget(acl = {}) {
  const configured = Number(acl?.loop?.max_tool_calls);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 0;
}

export function buildToolCallBudgetMessage(limit) {
  return `Tool not executed: this turn reached its limit of ${limit} tool calls. Do not call more tools. Answer now with what you already have, and tell the user what is missing and how to narrow the request.`;
}

/**
 * Wraps a turn's tools so at most `limit` calls execute per turn, whatever the
 * tool. Later calls return a message instead of running. The count is not reset
 * by a provider-error retry: calls that ran before it have already had their
 * cost. `onExceeded` fires once. limit 0 returns the tools untouched.
 */
export function wrapToolsWithCallBudget(tools, { limit = 0, onExceeded = () => {} } = {}) {
  if (!tools || !limit) return tools;
  let executed = 0;
  let reported = false;
  return Object.fromEntries(Object.entries(tools).map(([name, def]) => {
    if (typeof def?.execute !== "function") return [name, def];
    return [name, {
      ...def,
      execute: async (input, options) => {
        if (executed >= limit) {
          if (!reported) {
            reported = true;
            onExceeded({ name, limit });
          }
          return buildToolCallBudgetMessage(limit);
        }
        executed += 1;
        return def.execute(input, options);
      },
    }];
  }));
}
