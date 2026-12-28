/**
 * Client hook that accumulates the live activity feed for a turn and exposes
 * derived rows + the current phase. Phase 2 themes consume this; Phase 1 wires
 * the stream into it but renders nothing.
 *
 * Transient `data-activity` parts don't carry a message id (they arrive while
 * the assistant message is still forming), so the model is scoped to "the
 * current in-flight turn": call `reset()` when a new turn starts and `ingest()`
 * for each event from useChat's onData. On turn completion the caller can
 * snapshot `rows`/`events` against the finalized assistant message id.
 */

import { useCallback, useMemo, useState } from "react";
import type { ActivityEvent } from "./events";
import { deriveActivityRows, latestPhase } from "./derive";

export function useActivityModel() {
  const [events, setEvents] = useState<ActivityEvent[]>([]);

  const ingest = useCallback((event: ActivityEvent) => {
    setEvents((prev) => [...prev, event]);
  }, []);

  const reset = useCallback(() => setEvents([]), []);

  const rows = useMemo(() => deriveActivityRows(events), [events]);
  const phase = useMemo(() => latestPhase(events), [events]);

  return { events, rows, phase, ingest, reset };
}
