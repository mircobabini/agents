/**
 * Late-bound activity sink. Tools are built before the stream writer exists,
 * so the chat route hands tools this sink and attaches the emitter once the
 * UI stream starts. Emits before attach (or after detach) are dropped.
 */

import type { ActivityEvent } from "./events";

export type ActivitySink = {
  emit: (event: ActivityEvent) => void;
  attach: (fn: ((event: ActivityEvent) => void) | null) => void;
};

export function createActivitySink(): ActivitySink {
  let target: ((event: ActivityEvent) => void) | null = null;
  return {
    emit: (event) => {
      try {
        target?.(event);
      } catch {
        // Best-effort diagnostics only.
      }
    },
    attach: (fn) => {
      target = fn;
    },
  };
}
