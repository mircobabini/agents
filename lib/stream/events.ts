/**
 * Activity event vocabulary — the shared contract between the server stream
 * pipeline and the client activity model.
 *
 * These events are emitted server-side as **transient** `data-activity` parts
 * (see lib/stream/emitters.ts). Transient parts are delivered to the client via
 * useChat's `onData` callback and are NEVER persisted to the message in the DB.
 * That keeps the persisted message shape (and old-thread replay) byte-for-byte
 * unchanged while still giving the live UI a rich, verbose feed of what the
 * agent is doing.
 *
 * This module has zero Node/React deps so it can be imported from both the
 * server route and client components.
 *
 * Phase 1 note: events flow end-to-end but no theme renders them yet. The
 * Phase 2 themes (Signal / Timeline / Narrator / Terminal) consume this model.
 */

/** The transient data-part type name carried on the UI message stream. */
export const ACTIVITY_PART_TYPE = "data-activity" as const;

/** Lightweight token-usage snapshot (a subset of the SDK's usage object). */
export type TokenUsageLite = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  model?: string;
};

/**
 * Coarse phase categories the agent moves through during a turn. The server
 * emits the raw category; a client theme is free to refine the *label* (e.g.
 * map a "tool" phase on `updateArtifact` to "Writing the document") via the
 * label map in lib/stream/labels.ts.
 */
export type ActivityPhase =
  | "routing" // picking the model / mode
  | "thinking" // extended-reasoning tokens flowing
  | "tool" // a tool call is in flight
  | "responding" // final answer text streaming
  | "done";

/**
 * A single thing-the-agent-did event. Discriminated on `kind`. Every event
 * carries `at` (epoch ms, server clock) so the client can compute durations
 * without trusting client-side arrival timing.
 */
export type ActivityEvent =
  | {
      kind: "routing";
      at: number;
      model: string;
      mode?: string | null;
      confidence?: number | null;
      reason?: string | null;
    }
  | { kind: "step-start"; at: number; index: number }
  | {
      kind: "step-finish";
      at: number;
      index: number;
      hasText: boolean;
      toolNames: string[];
      usage?: TokenUsageLite;
    }
  | { kind: "tool-start"; at: number; toolCallId: string; toolName: string }
  | {
      kind: "tool-end";
      at: number;
      toolCallId: string;
      toolName: string;
      ok: boolean;
    }
  | { kind: "phase"; at: number; phase: ActivityPhase }
  | { kind: "token-usage"; at: number; usage: TokenUsageLite }
  | { kind: "notice"; at: number; level: "info" | "warn"; text: string }
  // Delegate workers: the subagent resolved its profile/model, and each of its
  // own tool calls, tagged with the parent `delegate` toolCallId.
  | {
      kind: "subagent-start";
      at: number;
      parentToolCallId: string;
      profile: string;
      model: string;
      tier?: string;
    }
  | {
      kind: "subtool-start";
      at: number;
      parentToolCallId: string;
      toolCallId: string;
      toolName: string;
      /** Key argument (query, URL, path), already shortened. */
      arg?: string;
    }
  | {
      kind: "subtool-end";
      at: number;
      parentToolCallId: string;
      toolCallId: string;
      toolName: string;
      ok: boolean;
      /** One-line result summary. */
      result?: string;
    };

/** Type guard for a `data-activity` part arriving on the client. */
export function isActivityDataPart(
  part: unknown,
): part is { type: typeof ACTIVITY_PART_TYPE; data: ActivityEvent } {
  return (
    !!part &&
    typeof part === "object" &&
    (part as { type?: unknown }).type === ACTIVITY_PART_TYPE &&
    typeof (part as { data?: unknown }).data === "object"
  );
}

/**
 * A normalized, render-ready row derived from one or more ActivityEvents (and/
 * or persisted message parts). This is what the client activity model produces
 * and what themes render. Kept intentionally presentation-agnostic.
 */
export type ActivityRow = {
  /** Stable id for React keys: toolCallId, `step-N`, or a synthetic id. */
  id: string;
  kind: "routing" | "thinking" | "tool" | "step" | "notice" | "responding";
  /** Raw technical label, e.g. "updateArtifact" or "skill-tier:mid". */
  label: string;
  /** Optional secondary detail, e.g. a path or model reason. */
  detail?: string;
  /** Tool name when kind === "tool". */
  toolName?: string;
  /** Free-text body — reasoning content, notice text. */
  text?: string;
  /** Artifact path (tool rows that touch an artifact). */
  path?: string;
  /** Artifact / row title. */
  title?: string;
  /** Tool call id (for artifact-click + timing joins). */
  toolCallId?: string;
  /** Raw tool call input/arguments (verbose detail). */
  input?: unknown;
  /** Raw tool output/response (verbose detail). */
  output?: unknown;
  /** Bounded tool error preview. */
  errorText?: string;
  /** Whether the underlying tool reported success. */
  ok?: boolean;
  /** Token usage snapshot, when known. */
  usage?: TokenUsageLite;
  /** Epoch ms when the row started. */
  startedAt?: number;
  /** Epoch ms when the row finished (undefined while in flight). */
  endedAt?: number;
  /** Convenience: endedAt - startedAt when both known. */
  durationMs?: number;
  /** True while the row is still active. */
  active?: boolean;
  /** Key argument of a tool call (query, URL host + path, file), shortened. */
  arg?: string;
  /** One-line result summary once the call finished. */
  result?: string;
  /** Delegate rows: the worker's model and tier, once known. */
  model?: string;
  tier?: string;
  /** Delegate rows: the worker's own tool calls (live events or persisted trace). */
  children?: ActivityRow[];
  /** Delegate rows: how many calls the worker made, including any past the trace cap. */
  childTotal?: number;
};
