/**
 * Unified activity-row builder. Combines three sources into one ordered list
 * of enriched ActivityRows that ActivityView renders:
 *
 *   1. message.parts  — content + state (reasoning text, tool calls/outputs,
 *      artifact paths). Always present, live and on reload.
 *   2. live events     — routing decision, per-tool start/end timing, phases,
 *      token usage. Present only during/just-after a streaming turn.
 *   3. metadata        — the auto-router's resolvedModel/suggestedMode, used to
 *      reconstruct a routing row when live events are gone (reload).
 *
 * The view never touches parts or events directly — it consumes `rows` +
 * `summary`. No React/Node deps.
 */

import type { ActivityEvent, ActivityRow } from "./events";

export type ActivitySummary = {
  stepCount: number;
};

export type BuildRowsInput = {
  parts?: unknown[];
  events?: ActivityEvent[];
  metadata?: {
    resolvedModel?: string;
    suggestedMode?: string;
    modeConfidence?: number | null;
  } | null;
  /**
   * Whether to emit the routing row. When a message is rendered as multiple
   * interleaved activity segments, only the first segment includes it.
   * Defaults to true.
   */
  includeRouting?: boolean;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
type LoosePart = { type: string } & Record<string, any>;

function partToolName(p: LoosePart): string {
  if (p.type === "dynamic-tool" && typeof p.toolName === "string") return p.toolName;
  if (p.type.startsWith("tool-")) return p.type.slice(5);
  return "tool";
}

function isToolPart(p: LoosePart): boolean {
  return p.type.startsWith("tool-") || p.type === "dynamic-tool";
}

function scalarDetail(value: unknown): string | null {
  if (typeof value === "string") return value.slice(0, 120);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

export function toolOutputDetail(output: unknown): string {
  if (typeof output === "string") return output.slice(0, 120);
  if (!output || typeof output !== "object") return "Tool output available";
  const record = output as Record<string, unknown>;
  const fields = ["action", "path", "title", "error", "count"];
  const details = fields.flatMap((field) => {
    const value = scalarDetail(record[field]);
    return value ? [`${field}: ${value}`] : [];
  });
  return details.length > 0 ? details.join(" · ").slice(0, 120) : "Tool output available";
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export function buildActivityRows(input: BuildRowsInput): {
  rows: ActivityRow[];
  summary: ActivitySummary;
} {
  const parts = (input.parts ?? []) as LoosePart[];
  const events = input.events ?? [];

  // ── Index live events for timing + routing overlays ──────────────────────
  const toolStart = new Map<string, number>();
  const toolEnd = new Map<string, { at: number; ok: boolean }>();
  let routing: Extract<ActivityEvent, { kind: "routing" }> | null = null;
  let stepCount = 0;

  for (const e of events) {
    switch (e.kind) {
      case "routing":
        routing = e;
        break;
      case "tool-start":
        toolStart.set(e.toolCallId, e.at);
        break;
      case "tool-end":
        toolEnd.set(e.toolCallId, { at: e.at, ok: e.ok });
        break;
      case "step-finish":
        stepCount = Math.max(stepCount, e.index + 1);
        break;
      default:
        break;
    }
  }

  const rows: ActivityRow[] = [];

  // ── Routing row (events first, else reconstruct from metadata) ───────────
  const includeRouting = input.includeRouting !== false;
  if (includeRouting && routing) {
    rows.push({
      id: "routing",
      kind: "routing",
      label: routing.model,
      detail: routing.reason ?? (routing.mode ? `mode: ${routing.mode}` : undefined),
      startedAt: routing.at,
      endedAt: routing.at,
    });
  } else if (includeRouting && input.metadata?.resolvedModel) {
    rows.push({
      id: "routing",
      kind: "routing",
      label: input.metadata.resolvedModel,
      detail: input.metadata.suggestedMode ? `mode: ${input.metadata.suggestedMode}` : undefined,
    });
  }

  // ── Content rows from parts, in chronological order ──────────────────────
  let toolSeq = 0;
  let reasoningSeq = 0;

  for (const p of parts) {
    if (p.type === "reasoning" && typeof p.reasoning === "string") {
      if (p.reasoning.trim()) {
        rows.push({
          id: `reasoning-${reasoningSeq++}`,
          kind: "thinking",
          label: "thinking",
          text: p.reasoning,
        });
      }
    } else if (isToolPart(p)) {
      const toolName = partToolName(p);
      const toolCallId: string = typeof p.toolCallId === "string" ? p.toolCallId : `tool-${toolSeq}`;
      const state: string = typeof p.state === "string" ? p.state : "";
      const out = (p.output ?? null) as Record<string, unknown> | null;

      const row: ActivityRow = {
        id: toolCallId,
        kind: "tool",
        label: toolName,
        toolName,
        toolCallId,
        input: p.input,
        output: p.output,
        errorText: typeof p.errorText === "string" ? p.errorText.slice(0, 2000) : undefined,
      };

      // Workspace-file enrichment (mirrors ToolCallBox behavior).
      if (["updateArtifact", "writeFile", "editFile"].includes(toolName) && (out?.action === "artifact_update" || out?.action === "file_write")) {
        row.title = (out.title as string) || "Untitled";
        row.path = (out.path as string) || "";
      } else if (["patchArtifact", "patchFile"].includes(toolName) && (out?.action === "artifact_patch" || out?.action === "file_patch")) {
        row.path = (out.path as string) || "";
        const opCount = Array.isArray(out.operations) ? out.operations.length : 0;
        row.title = `${opCount} edit${opCount !== 1 ? "s" : ""}`;
      } else if (toolName === "delegate") {
        // Subagent worker: title = which profile, detail = the task (or error).
        // Works while still running (input present, output not yet).
        const inp = (p.input ?? null) as Record<string, unknown> | null;
        const task = typeof inp?.task === "string" ? inp.task : "";
        const delegateError = scalarDetail(out?.error);
        row.title =
          (typeof out?.profile === "string" && out.profile) ||
          (typeof inp?.agent === "string" && inp.agent) ||
          "auto";
        row.detail = delegateError
          ? `failed: ${delegateError.slice(0, 100)}`
          : task.slice(0, 120);
      } else if (out != null) {
        row.detail = toolOutputDetail(p.output);
      }

      // Timing from live events, else infer activity from part state.
      const startedAt = toolStart.get(toolCallId);
      const ended = toolEnd.get(toolCallId);
      const doneByState = state === "output-available" || state === "output-error";
      if (startedAt) row.startedAt = startedAt;
      if (ended) {
        row.endedAt = ended.at;
        row.ok = ended.ok;
      } else if (doneByState) {
        row.ok = state !== "output-error";
      }
      if (row.startedAt && row.endedAt) row.durationMs = row.endedAt - row.startedAt;
      row.active = !ended && !doneByState;

      toolSeq++;
      rows.push(row);
    }
  }

  return {
    rows,
    summary: { stepCount },
  };
}
