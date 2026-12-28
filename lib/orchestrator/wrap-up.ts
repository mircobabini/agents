/**
 * Bulk worker lifecycle actions for an orchestrator thread:
 * send /done to managed worker sessions and/or close + archive them.
 */
import { setInboxMark } from "@/lib/inbox";
import { closeSession, promptSession } from "@/lib/sessions/service";
import { listManagedWorkers, markWorkerPendingArchive } from "./store";
import { cancelOpenTasksForWorker } from "./tasks";

export type WrapUpAction = "done" | "archive" | "done_and_archive";

export type WrapUpResult = {
  sentDone: string[];
  archived: string[];
  /** Live sessions where /done was sent and auto-archive will fire once that turn completes. */
  queuedArchive: string[];
  skipped: Array<{ workerThreadId: string; reason: string }>;
  /** Non-terminal tasks of wrapped workers, now cancelled. */
  cancelledTasks: string[];
  errors: Array<{ workerThreadId: string; error: string }>;
};

export async function wrapUpManagedWorkers(opts: {
  orchestratorThreadId: string;
  userId: number;
  action: WrapUpAction;
  workerIds?: string[];
  /** When true, also close + archive workers currently marked working/blocked. */
  force?: boolean;
  /** Threads already wrapped in this call tree (guards against link cycles). */
  seen?: Set<string>;
}): Promise<WrapUpResult> {
  const seen = opts.seen ?? new Set<string>([opts.orchestratorThreadId]);
  const all = listManagedWorkers(opts.orchestratorThreadId, opts.userId);
  const filter = opts.workerIds?.length ? new Set(opts.workerIds) : null;
  const targets = (filter ? all.filter((w) => filter.has(w.workerThreadId)) : all.filter((w) => !w.archived))
    .filter((w) => !seen.has(w.workerThreadId));
  for (const w of targets) seen.add(w.workerThreadId);

  const out: WrapUpResult = { sentDone: [], archived: [], queuedArchive: [], skipped: [], errors: [], cancelledTasks: [] };

  for (const w of targets) {
    const before = out.sentDone.length + out.archived.length;
    await wrapOne(w, opts, out);
    // A worker that was wrapped up takes its own managed sub-workers with it.
    if (out.sentDone.length + out.archived.length > before) {
      out.cancelledTasks.push(...cancelOpenTasksForWorker(w.workerThreadId));
      const sub = await wrapUpManagedWorkers({ orchestratorThreadId: w.workerThreadId, userId: opts.userId, action: opts.action, force: opts.force, seen });
      out.sentDone.push(...sub.sentDone);
      out.archived.push(...sub.archived);
      out.queuedArchive.push(...sub.queuedArchive);
      out.skipped.push(...sub.skipped);
      out.errors.push(...sub.errors);
      out.cancelledTasks.push(...sub.cancelledTasks);
    }
  }

  return out;
}

async function wrapOne(
  w: ReturnType<typeof listManagedWorkers>[number],
  opts: { orchestratorThreadId: string; userId: number; action: WrapUpAction; force?: boolean },
  out: WrapUpResult,
): Promise<void> {
  const busy = w.status === "working" || w.status === "blocked";

  if (opts.action === "done" || opts.action === "done_and_archive") {
    if (!w.sessionOpen) {
      if (opts.action === "done") {
        out.skipped.push({ workerThreadId: w.workerThreadId, reason: "no_open_session" });
        return;
      }
    } else if (busy && (!opts.force || opts.action === "done_and_archive")) {
      out.skipped.push({ workerThreadId: w.workerThreadId, reason: `session_${w.status}` });
      return;
    } else {
      const queueArchive = opts.action === "done_and_archive";
      if (queueArchive) {
        // Arm auto-archive before sending /done so a fast turn can't race ahead of the flag.
        markWorkerPendingArchive(opts.orchestratorThreadId, w.workerThreadId, opts.userId, true);
      }
      try {
        await promptSession(w.workerThreadId, "/done", null, opts.userId);
        out.sentDone.push(w.workerThreadId);
        if (queueArchive) {
          out.queuedArchive.push(w.workerThreadId);
          return;
        }
      } catch (err) {
        if (queueArchive) {
          markWorkerPendingArchive(opts.orchestratorThreadId, w.workerThreadId, opts.userId, false);
        }
        out.errors.push({ workerThreadId: w.workerThreadId, error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
  }

  if (opts.action === "archive" || opts.action === "done_and_archive") {
    if (busy && !opts.force) {
      out.skipped.push({ workerThreadId: w.workerThreadId, reason: `session_${w.status}` });
      return;
    }
    try {
      if (w.sessionOpen) {
        await closeSession(w.workerThreadId, { confirmed: true });
      }
      // setInboxMark("archive") clears pinned_at and expires pending decisions for this worker.
      setInboxMark(opts.userId, w.workerThreadId, "archive");
      out.archived.push(w.workerThreadId);
    } catch (err) {
      out.errors.push({ workerThreadId: w.workerThreadId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
