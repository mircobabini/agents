/**
 * Pure derivation: a flat list of ActivityEvents -> ordered, render-ready
 * ActivityRows with start/end timing folded in. No React, no side effects, so
 * it's trivially testable and reusable by any Phase 2 theme.
 *
 * Tool start/end events are paired by toolCallId. Phase changes bracket
 * "thinking"/"responding" rows. routing produces a single routing row. This is
 * the first-pass shape; themes can post-process the rows however they like.
 */

import type { ActivityEvent, ActivityPhase, ActivityRow } from "./events";

/** Most recent phase seen in the event list (or null). */
export function latestPhase(events: ActivityEvent[]): ActivityPhase | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === "phase") return e.phase;
    if (e.kind === "routing") return "routing";
  }
  return null;
}

/** Fold events into ordered rows. In-flight rows have `active: true`. */
export function deriveActivityRows(events: ActivityEvent[]): ActivityRow[] {
  const rows: ActivityRow[] = [];
  const toolRowById = new Map<string, ActivityRow>();
  let openPhaseRow: ActivityRow | null = null;

  const closePhaseRow = (at: number) => {
    if (openPhaseRow && !openPhaseRow.endedAt) {
      openPhaseRow.endedAt = at;
      openPhaseRow.active = false;
    }
    openPhaseRow = null;
  };

  for (const e of events) {
    switch (e.kind) {
      case "routing":
        rows.push({
          id: "routing",
          kind: "routing",
          label: e.model,
          detail: e.reason ?? (e.mode ? `mode: ${e.mode}` : undefined),
          startedAt: e.at,
          endedAt: e.at,
        });
        break;

      case "phase": {
        // A phase change closes the previous bracketed phase row.
        closePhaseRow(e.at);
        if (e.phase === "thinking" || e.phase === "responding") {
          openPhaseRow = {
            id: `phase-${e.phase}-${e.at}`,
            kind: e.phase === "thinking" ? "thinking" : "responding",
            label: e.phase,
            startedAt: e.at,
            active: true,
          };
          rows.push(openPhaseRow);
        }
        break;
      }

      case "tool-start": {
        const row: ActivityRow = {
          id: e.toolCallId,
          kind: "tool",
          label: e.toolName,
          toolName: e.toolName,
          startedAt: e.at,
          active: true,
        };
        toolRowById.set(e.toolCallId, row);
        rows.push(row);
        break;
      }

      case "tool-end": {
        const row = toolRowById.get(e.toolCallId);
        if (row) {
          row.endedAt = e.at;
          row.active = false;
          row.ok = e.ok;
        }
        break;
      }

      case "notice":
        rows.push({
          id: `notice-${e.at}`,
          kind: "notice",
          label: e.text,
          detail: e.level,
          startedAt: e.at,
          endedAt: e.at,
        });
        break;

      case "step-finish":
      case "token-usage":
      default:
        // Carried in the raw event list for themes that want them; no row.
        break;
    }
  }

  return rows;
}
