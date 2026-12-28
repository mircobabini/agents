/**
 * Server-side activity emitter. Bound to a v6 UIMessageStream `writer`, it
 * translates streamText lifecycle callbacks (onChunk / onStepFinish) plus an
 * explicit routing call into transient `data-activity` parts on the stream.
 *
 * "Transient" means: delivered to the client via useChat's onData, never
 * written to the persisted message. So this whole feed is additive and
 * invisible to anything that doesn't opt in (Phase 1 = the current theme
 * ignores it -> zero display change).
 *
 * Every event passes through the `chat:activityEvent` filter before it's
 * written, so a plugin can rewrite or drop events:
 *   addFilter("chat:activityEvent", (ev) => ev.kind === "token-usage" ? null : ev);
 *
 * The `right moments` the plan referred to are exactly the methods here:
 * routing() at turn start, onChunk() per stream chunk, onStepFinish() per tool
 * loop step. Wire more by adding methods + calls; nothing else needs to change.
 */

import { applyFilters } from "@/lib/plugins/hooks";
import type {
  ActivityEvent,
  ActivityPhase,
  TokenUsageLite,
} from "./events";
import { ACTIVITY_PART_TYPE } from "./events";
import type { ServerEmitConfig } from "./config";

/** Minimal structural view of the SDK writer (avoids generic friction). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyWriter = { write: (part: any) => void };

type EmitterCtx = { agentSlug?: string | null; model?: string };

// Loose chunk/step shapes — the SDK unions are large; we only read a few fields.
/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyChunk = { type: string; toolCallId?: string; toolName?: string } & Record<string, any>;
type AnyStep = {
  text?: string;
  toolCalls?: Array<{ toolName?: string; toolCallId?: string }>;
  usage?: any;
} & Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

export class ServerActivityEmitter {
  private write: (part: unknown) => void;
  private cfg: ServerEmitConfig;
  private ctx: EmitterCtx;
  private now: () => number;

  private stepIndex = 0;
  private lastPhase: ActivityPhase | null = null;
  private startedTools = new Set<string>();

  constructor(
    writer: AnyWriter,
    cfg: ServerEmitConfig,
    ctx: EmitterCtx = {},
    now: () => number = () => Date.now(),
  ) {
    this.write = (p) => writer.write(p);
    this.cfg = cfg;
    this.ctx = ctx;
    this.now = now;
  }

  /** Core sink: filter, then write as a transient data-activity part. */
  private emit(event: ActivityEvent): void {
    const filtered = applyFilters("chat:activityEvent", event, this.ctx) as
      | ActivityEvent
      | null
      | undefined;
    if (!filtered) return; // plugin dropped it
    try {
      this.write({ type: ACTIVITY_PART_TYPE, data: filtered, transient: true });
    } catch {
      // Stream may have closed (e.g. client aborted, or a late onFinish write).
      // Activity events are best-effort diagnostics — never let them break a turn.
    }
  }

  private setPhase(phase: ActivityPhase): void {
    if (!this.cfg.phases) return;
    if (this.lastPhase === phase) return;
    this.lastPhase = phase;
    this.emit({ kind: "phase", at: this.now(), phase });
  }

  /** Emit the auto-router decision at the very start of the turn. */
  routing(info: {
    model: string;
    mode?: string | null;
    confidence?: number | null;
    reason?: string | null;
  }): void {
    if (this.cfg.routing) {
      this.emit({
        kind: "routing",
        at: this.now(),
        model: info.model,
        mode: info.mode ?? null,
        confidence: info.confidence ?? null,
        reason: info.reason ?? null,
      });
    }
    this.setPhase("routing");
  }

  /** Wire to streamText `onChunk`. Tracks phase + per-tool start timing. */
  onChunk(chunkInput: unknown): void {
    const chunk = chunkInput as AnyChunk;
    switch (chunk.type) {
      case "reasoning":
      case "reasoning-delta":
        this.setPhase("thinking");
        break;
      case "text":
      case "text-delta":
        this.setPhase("responding");
        break;
      case "tool-input-start":
      case "tool-call": {
        this.setPhase("tool");
        if (this.cfg.tools && chunk.toolCallId && !this.startedTools.has(chunk.toolCallId)) {
          this.startedTools.add(chunk.toolCallId);
          this.emit({
            kind: "tool-start",
            at: this.now(),
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName ?? "tool",
          });
        }
        break;
      }
      case "tool-result": {
        if (this.cfg.tools && chunk.toolCallId) {
          this.emit({
            kind: "tool-end",
            at: this.now(),
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName ?? "tool",
            ok: (chunk as { isError?: boolean }).isError !== true,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  /** Wire to streamText `onStepFinish`. Emits step boundary + step usage. */
  onStepFinish(stepInput: unknown): void {
    const step = stepInput as AnyStep;
    const index = this.stepIndex++;
    if (this.cfg.steps) {
      const toolNames = (step.toolCalls ?? [])
        .map((t) => t.toolName)
        .filter((n): n is string => !!n);
      this.emit({
        kind: "step-finish",
        at: this.now(),
        index,
        hasText: !!(step.text && step.text.trim()),
        toolNames,
        usage: this.cfg.tokens ? normalizeUsage(step.usage, this.ctx.model) : undefined,
      });
    }
  }

  /** Pass through an event produced elsewhere (delegate workers' tool calls). */
  forward(event: ActivityEvent): void {
    if (!this.cfg.tools) return;
    this.emit(event);
  }

  /** Mark the turn complete. */
  done(): void {
    this.setPhase("done");
  }

  /** Free-form notice (warnings, info). */
  notice(level: "info" | "warn", text: string): void {
    this.emit({ kind: "notice", at: this.now(), level, text });
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function normalizeUsage(usage: any, model?: string): TokenUsageLite | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.inputTokenDetails?.cacheReadTokens ?? usage.cacheReadTokens,
    cacheWriteTokens: usage.inputTokenDetails?.cacheWriteTokens ?? usage.cacheWriteTokens,
    model,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */
