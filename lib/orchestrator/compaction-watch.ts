/** Watcher side of compaction hand-backs: spot compaction markers in new transcript items. */
import * as herdr from "@/lib/sessions/herdr.js";
import { hookGraceFor, isCompactionItem, notePostCompactionContext, recordCompaction, takesHandback, wantsPostContext, type CompactionMarker } from "./compaction";
import { scheduleOrchestratorWake } from "./events";

type Session = { thread_id: string; transcript_source: string | null; transcript_path: string | null; herdr_server: string | null };
type Item = { id?: string; role?: string; ts?: string | null; compaction?: unknown };

/** Markers older than this when first read are history, not a compaction that just happened. */
export const STALE_MARKER_MS = 15 * 60_000;

/**
 * Log each compaction marker among freshly read items of a top orchestrator's transcript and
 * schedule the hand-back. Returns how many were new.
 */
export function noteCompactionItems(s: Session, items: Item[], now = Date.now()): number {
  // A rewound read (file rewrite, cursor reset) can hand back old markers; only fresh ones count.
  const fresh = (it: Item) => { const t = it.ts ? Date.parse(it.ts) : NaN; return !Number.isFinite(t) || t >= now - STALE_MARKER_MS; };
  const markers = items.filter((it) => isCompactionItem(it) && it.id && fresh(it));
  if (!markers.length || !takesHandback(s.thread_id)) return 0;
  let added = 0;
  for (const m of markers) {
    const harness = s.transcript_source ?? null;
    const grace = hookGraceFor(s.thread_id, harness);
    if (recordCompaction({ threadId: s.thread_id, harness, marker: m as CompactionMarker, now, hookGraceMs: grace })) {
      added++;
      scheduleOrchestratorWake(s.thread_id, grace ? grace + 1000 : 0);
    }
  }
  return added;
}

/** Logs that drop pre-compaction usage once compacted, so a later reading is the after-size (Codex's doesn't). */
const AFTER_SIZE_SOURCES = new Set(["claude", "agy", "pi"]);

/** After a turn ends, record the context size the compaction left, when the log shows it. */
export async function backfillPostCompactionContext(s: Session): Promise<void> {
  if (!s.transcript_source || !s.transcript_path || !AFTER_SIZE_SOURCES.has(s.transcript_source)) return;
  if (!wantsPostContext(s.thread_id)) return;
  const summary = await herdr.sessionFileSummary({ source: s.transcript_source, path: s.transcript_path }, s.herdr_server);
  notePostCompactionContext(s.thread_id, summary?.context_tokens ?? null);
}
