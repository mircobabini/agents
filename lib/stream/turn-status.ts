/**
 * The running status line under a verbose turn ("Researching… · 3 helpers
 * running · 9 tool calls · 2m 10s"): the verb plus counts, derived from the
 * turn's rows and live events. No "@/" imports so node:test can load it.
 */

import type { ActivityEvent, ActivityPhase, ActivityRow } from "./events";

export type TurnStatus = {
  verb: string;
  helpersRunning: number;
  toolCalls: number;
};

const PROFILE_VERBS: Record<string, string> = {
  researcher: "Researching",
  analyst: "Analyzing",
  writer: "Drafting",
  developer: "Coding",
  reviewer: "Reviewing",
};

/** Verb for a single in-flight tool, by name. */
export function toolVerb(toolName: string): string {
  if (/memory|recall/i.test(toolName)) return "Recalling";
  if (/search|grep|find|query|lookup/i.test(toolName)) return "Searching";
  if (/command|shell|bash|exec|terminal|run/i.test(toolName)) return "Running";
  if (/write|edit|patch|update|save|store|create/i.test(toolName)) return "Writing";
  if (/read|fetch|url|get|open|list|view|browse|screenshot/i.test(toolName)) return "Reading";
  return "Working";
}

const PHASE_VERBS: Partial<Record<ActivityPhase, string>> = {
  routing: "Routing",
  thinking: "Thinking",
  responding: "Writing the reply",
};

export function turnStatus(rows: ActivityRow[], events: ActivityEvent[], phase: ActivityPhase | null): TurnStatus {
  const tools = rows.filter((r) => r.kind === "tool");
  const helpers = tools.filter((r) => r.toolName === "delegate" && r.active);

  // Tool calls this turn: own non-delegate calls plus every worker call.
  // Events cover the whole turn; rows only this segment, so take the larger.
  let fromEvents = 0;
  for (const e of events) {
    if (e.kind === "subtool-start") fromEvents++;
    else if (e.kind === "tool-start" && e.toolName !== "delegate") fromEvents++;
  }
  const fromRows = tools.reduce(
    (n, r) => n + (r.toolName === "delegate" ? (r.children?.length ?? 0) : 1),
    0,
  );

  let verb: string;
  if (helpers.length) {
    const verbs = new Set(helpers.map((h) => PROFILE_VERBS[h.title ?? ""] ?? "Delegating"));
    verb = verbs.size === 1 ? [...verbs][0] : "Delegating";
  } else {
    const active = tools.find((r) => r.active);
    verb = active ? toolVerb(active.toolName ?? active.label) : (phase && PHASE_VERBS[phase]) || "Working";
  }

  return { verb, helpersRunning: helpers.length, toolCalls: Math.max(fromEvents, fromRows) };
}

/**
 * Rows to show in the live list: the last `limit` rows plus every row still
 * running, in order. `hidden` counts the finished rows folded into "+N earlier".
 */
export function foldLiveRows(rows: ActivityRow[], limit: number): { visible: ActivityRow[]; hidden: number } {
  if (rows.length <= limit) return { visible: rows, hidden: 0 };
  const cutoff = rows.length - limit;
  const visible = rows.filter((r, i) => i >= cutoff || r.active);
  return { visible, hidden: rows.length - visible.length };
}
