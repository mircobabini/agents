"use client";

/**
 * ChatActivity — the render entry point the workspace drops in wherever the
 * agent's activity should appear (the pre-message indicator and inside each
 * assistant MessageBubble). It builds the enriched rows once and hands them to
 * the single ActivityView, whose level (minimal/normal/verbose) comes from
 * config.verbosity.
 */

import { useMemo } from "react";
import type { UIMessage } from "ai";
import { buildActivityRows } from "@/lib/stream/build-rows";
import { latestPhase } from "@/lib/stream/derive";
import { enrichActivityRows } from "@/lib/stream/tool-brief";
import type { ActivityEvent } from "@/lib/stream/events";
import type { ChatConfig } from "@/lib/stream/config";
import ActivityView from "./chat-themes/activity-view";

export type ChatActivityProps = {
  parts: UIMessage["parts"];
  events: ActivityEvent[];
  metadata?: { resolvedModel?: string; suggestedMode?: string; modeConfidence?: number | null } | null;
  isStreaming: boolean;
  startedAt: number | null;
  config: ChatConfig;
  onArtifactClick?: (path: string, toolCallId: string) => void;
  /** Last activity segment of the message (default true for single-segment). */
  isTail?: boolean;
  /** Include the routing row (first segment only; default true). */
  showRouting?: boolean;
};

export function ChatActivity(props: ChatActivityProps) {
  const isTail = props.isTail !== false;
  const showRouting = props.showRouting !== false;
  const verbose = props.config.verbosity === "verbose";
  const { rows, summary } = useMemo(() => {
    const built = buildActivityRows({
      parts: props.parts as unknown[],
      events: props.events,
      metadata: props.metadata,
      includeRouting: showRouting,
    });
    return verbose ? { ...built, rows: enrichActivityRows(built.rows, props.events) } : built;
  }, [props.parts, props.events, props.metadata, showRouting, verbose]);
  const phase = useMemo(() => latestPhase(props.events), [props.events]);

  return (
    <ActivityView
      rows={rows}
      summary={summary}
      events={props.events}
      phase={phase}
      isStreaming={props.isStreaming}
      isTail={isTail}
      startedAt={props.startedAt}
      config={props.config}
      onArtifactClick={props.onArtifactClick}
    />
  );
}
