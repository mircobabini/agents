/** Decision-card flag ids and harness kinds, import-free so client components can use them. */

/** Experimental flag: decision cards in plain agent session chats (separate from `orchestrator`). */
export const SESSION_DECISIONS_FEATURE = "orchestrator.session_decisions";
/** Harness kinds whose session chats can take decision cards (never Shell, never built-in Chat). */
export const SESSION_DECISION_KINDS: ReadonlySet<string> = new Set(["claude", "agy", "codex", "pi"]);
