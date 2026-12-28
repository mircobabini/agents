/**
 * Label mapping for activity rows — turns technical identifiers into
 * human-friendly copy. Themes opt in: the "current"/default theme ignores this
 * entirely (Phase 1 = no display change); the Phase 2 "Narrator" theme leans on
 * it hard ("updateArtifact" -> "Writing the document").
 *
 * Overridable through the existing WP-style filter system so agents and plugins
 * can tweak wording:
 *
 *   addFilter("chat:labelMap", (map) => ({ ...map, myTool: "Doing the thing" }));
 *
 * Pure data + a couple of lookups. No Node/React deps — safe on both sides.
 */

import { applyFilters } from "@/lib/plugins/hooks";
import type { ActivityPhase } from "./events";

/** Default technical-identifier -> friendly-phrase map for known tools. */
export const DEFAULT_TOOL_LABELS: Record<string, string> = {
  updateArtifact: "Writing the document",
  patchArtifact: "Editing the document",
  recallMemory: "Recalling what I know",
  storeMemory: "Saving that for later",
  read_my_interests: "Reviewing my interests",
  reading_history_stats: "Checking what I've read",
  read_url: "Reading a page",
  web_fetch: "Fetching a page",
  web_search: "Searching the web",
  delegate: "Delegating to a subagent",
};

/** Default phase -> friendly-phrase map. */
export const DEFAULT_PHASE_LABELS: Record<ActivityPhase, string> = {
  routing: "Sizing up the question",
  thinking: "Thinking it through",
  tool: "Working on it",
  responding: "Writing the response",
  done: "Done",
};

/** Resolve a tool's friendly label (filterable). Falls back to the raw name. */
export function toolLabel(toolName: string): string {
  const map = applyFilters("chat:labelMap", DEFAULT_TOOL_LABELS) as Record<string, string>;
  return map[toolName] ?? toolName;
}

/** Resolve a phase's friendly label (filterable). */
export function phaseLabel(phase: ActivityPhase): string {
  const map = applyFilters(
    "chat:phaseLabelMap",
    DEFAULT_PHASE_LABELS,
  ) as Record<ActivityPhase, string>;
  return map[phase] ?? phase;
}
