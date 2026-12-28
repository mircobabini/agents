/**
 * Chat presentation config — the activity verbosity level the chat renders at,
 * plus the server-side emitter toggles.
 */

import { applyFilters } from "@/lib/plugins/hooks";

export type ChatVerbosity = "minimal" | "normal" | "verbose";

/** The three Chat Activity Style levels shown in Settings. */
export type ActivityLevel = ChatVerbosity;
export const ACTIVITY_LEVEL_KEY = "agents-chat-activity-level";
export const DEFAULT_ACTIVITY_LEVEL: ActivityLevel = "normal";
export const ACTIVITY_LEVELS: { id: ActivityLevel; label: string; description: string }[] = [
  { id: "minimal", label: "Minimal", description: "Just a working indicator and timer. Disappears when done." },
  { id: "normal", label: "Normal", description: "Friendly status while working, with an expandable summary." },
  { id: "verbose", label: "Verbose", description: "Live tool-by-tool calls with names, paths, and durations." },
];

export type ChatConfig = {
  verbosity: ChatVerbosity;
};

export const DEFAULT_CHAT_CONFIG: ChatConfig = {
  verbosity: "normal",
};

/** Context passed to the `chat:emit` and `chat:textTransforms` filters so overrides can be conditional. */
export type ChatConfigContext = {
  agentSlug?: string | null;
  isAdmin?: boolean;
};

/**
 * Which server-side emitters fire. Default: everything on (Phase 1 builds the
 * "most verbose" superset; transient events are ignored by the current theme so
 * emitting them costs nothing visible). Filterable per-agent via `chat:emit`.
 */
export type ServerEmitConfig = {
  routing: boolean;
  steps: boolean;
  tools: boolean;
  phases: boolean;
  tokens: boolean;
};

export const DEFAULT_EMIT_CONFIG: ServerEmitConfig = {
  routing: true,
  steps: true,
  tools: true,
  phases: true,
  tokens: true,
};

export function resolveEmitConfig(ctx: ChatConfigContext = {}): ServerEmitConfig {
  return applyFilters("chat:emit", { ...DEFAULT_EMIT_CONFIG }, ctx) as ServerEmitConfig;
}
