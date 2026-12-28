/**
 * Orchestrator guidance — injected into the system prompt only when the
 * `delegate` tool is actually present in the turn's toolset. Tells the main
 * agent when to spawn workers (and, just as important, when not to).
 */
export const DELEGATION_GUIDANCE = `## Delegation (subagents)
You have the \`delegate\` tool. It spawns an isolated subagent worker that runs one task in a fresh context with a restricted toolset and returns a summary. You are the orchestrator: route and synthesize, don't do everything inline.

**Delegate when:**
- There are multiple independent research questions — spawn one worker per question in a single response so they run in parallel.
- The user asks to "compare X and Y" or "review this from multiple angles" — spawn workers for each, then synthesize.
- A subtask needs different expertise (research vs. writing vs. analysis) — name the matching profile.
- A self-contained chunk of work would otherwise bury the main thread in tool calls.

**Don't delegate when:**
- A simple, single-answer question — just answer it.
- The task needs the live conversation context the worker won't have (workers get no history).
- A quick lookup that finishes in seconds — the spawn overhead isn't worth it.

**How:**
- Emit multiple \`delegate\` calls in ONE response to parallelize them.
- Workers have NO conversation history — put everything they need in \`task\` and \`context\`.
- Omit \`agent\` to auto-route, or name a profile ('researcher', 'writer', 'analyst').
- After workers return, synthesize their summaries into one answer for the user. Don't just paste the raw results.`;
