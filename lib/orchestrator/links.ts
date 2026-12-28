/**
 * Where a thread sits in an orchestrator tree: managed workers (linked under another
 * thread) get the worker briefing and are never auto-pinned; only a top orchestrator
 * (an orchestrator-workspace chat that isn't anyone's worker) gets the orchestrator role.
 */
import { getDb } from "@/lib/db";
import { workspaceIsOrchestrator } from "@/lib/sessions/workspace-config";
import { orchestratorEnabled } from "./enabled";

/** Most worker levels under a top orchestrator (worker, sub-worker); a depth-2 worker can't spawn. */
export const MAX_WORKER_DEPTH = 2;
/** Walk bound for lookups; links can't get this deep (linkWorker refuses past MAX_WORKER_DEPTH). */
const WALK_LIMIT = 64;

export type OrchestratorRole =
  | { kind: "orchestrator" }
  | { kind: "worker"; parentThreadId: string; topThreadId: string; depth?: number };

/** The thread a managed worker reports to (its latest link), or null when it isn't managed. */
export function parentOrchestratorOf(workerThreadId: string): string | null {
  const row = getDb().prepare(
    "SELECT orchestrator_thread_id AS id FROM orchestrator_workers WHERE worker_thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
  ).get(workerThreadId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** All worker thread ids linked under `orchestratorThreadId` (children and sub-workers), cycle-safe. */
export function descendantWorkerIds(orchestratorThreadId: string, userId?: number): string[] {
  const db = getDb();
  const stmt = userId === undefined
    ? db.prepare("SELECT worker_thread_id AS id FROM orchestrator_workers WHERE orchestrator_thread_id = ?")
    : db.prepare("SELECT worker_thread_id AS id FROM orchestrator_workers WHERE orchestrator_thread_id = ? AND user_id = ?");
  const seen = new Set<string>([orchestratorThreadId]);
  const out: string[] = [];
  const queue = [orchestratorThreadId];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    const rows = (userId === undefined ? stmt.all(parent) : stmt.all(parent, userId)) as Array<{ id: string }>;
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r.id);
      queue.push(r.id);
    }
  }
  return out;
}

/** The top of a worker's chain (itself when it isn't managed); stops on a cycle. */
export function topOrchestratorOf(threadId: string): string {
  const seen = new Set([threadId]);
  let top = threadId;
  for (let i = 0; i < WALK_LIMIT; i++) {
    const parent = parentOrchestratorOf(top);
    if (!parent || seen.has(parent)) break;
    seen.add(parent);
    top = parent;
  }
  return top;
}

/**
 * How many links sit above a thread (0 for a top orchestrator), or null when the chain
 * loops or passes through `avoid` (linking `avoid` under this thread would make a cycle).
 */
export function workerDepth(threadId: string, avoid?: string): number | null {
  const seen = new Set([threadId]);
  let at = threadId;
  for (let depth = 0; depth < WALK_LIMIT; depth++) {
    if (avoid && at === avoid) return null;
    const parent = parentOrchestratorOf(at);
    if (!parent) return depth;
    if (seen.has(parent)) return null;
    seen.add(parent);
    at = parent;
  }
  return null;
}

/** Null while the flag is off or for a plain chat outside an orchestrator workspace. */
export function orchestratorRole(threadId: string, workspace: Parameters<typeof workspaceIsOrchestrator>[0]): OrchestratorRole | null {
  if (!orchestratorEnabled() || !threadId) return null;
  const parent = parentOrchestratorOf(threadId);
  if (parent) return { kind: "worker", parentThreadId: parent, topThreadId: topOrchestratorOf(threadId), depth: workerDepth(threadId) ?? undefined };
  return workspaceIsOrchestrator(workspace) ? { kind: "orchestrator" } : null;
}
