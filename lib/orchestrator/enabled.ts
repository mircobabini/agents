/**
 * Two experimental flags share the decision queue:
 * - `orchestrator` (Settings → Features → Orchestrator chats): orchestrator workspaces, managed
 *   workers, wake-ups, pins, and their decision cards. Off, /api/orchestrator/* answers 404 (unless
 *   the other flag is on), orchestrator workspaces behave like plain ones, worker links and decision
 *   fences are ignored, and the inbox reports no decision or worker counts.
 * - `orchestrator.session_decisions` (Decision cards in agent chats): harness session chats started
 *   from the app get a decisions-only briefing, and their decision fences become cards for the user.
 *   It needs nothing from orchestrator workspaces and turns on none of the orchestrator's other parts.
 * Tables and rows stay as they are either way.
 */
import { isFeatureEnabled } from "@/lib/features";
import { getDb, getThread } from "@/lib/db";
import { getWorkspace } from "@/lib/workspaces";
import { workspaceIsOrchestrator } from "@/lib/sessions/workspace-config";

import { SESSION_DECISIONS_FEATURE, SESSION_DECISION_KINDS } from "./flags";

export { SESSION_DECISIONS_FEATURE, SESSION_DECISION_KINDS };
/** agent_sessions.decision_mode for a pane launched with the decisions-only briefing. */
export const SESSION_DECISION_MODE = "session";

export function orchestratorEnabled(): boolean {
  return isFeatureEnabled("orchestrator");
}

export function sessionDecisionsEnabled(): boolean {
  return isFeatureEnabled(SESSION_DECISIONS_FEATURE);
}

/** Either flag that brings decision cards (the shared Decisions view and decision routes). */
export function decisionsEnabled(): boolean {
  return orchestratorEnabled() || sessionDecisionsEnabled();
}

/** 404 for every orchestrator-only endpoint (workers, wrap-up, events) while its flag is off. */
export function orchestratorOffResponse(): Response | null {
  return orchestratorEnabled() ? null : Response.json({ error: "Not found" }, { status: 404 });
}

/** 404 for the shared decision endpoints while both flags are off. */
export function decisionsOffResponse(): Response | null {
  return decisionsEnabled() ? null : Response.json({ error: "Not found" }, { status: 404 });
}

/** True when the thread is (or was) linked under another thread as a managed worker. */
export function isManagedWorker(threadId: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM orchestrator_workers WHERE worker_thread_id = ? LIMIT 1").get(threadId);
}

/** Whether a session chat launching with this harness kind gets the decisions-only briefing (flag on, not a worker, not Shell). */
export function sessionDecisionsLaunch(threadId: string, harnessKind: string | null | undefined): boolean {
  return !!threadId && !!harnessKind && SESSION_DECISION_KINDS.has(harnessKind) && sessionDecisionsEnabled() && !isManagedWorker(threadId);
}

export type DecisionMode = "orchestrator" | "session";

/**
 * Whose cards a thread's ```decision fences become, or null when they stay code blocks:
 * - "session": the session-decisions flag is on and the thread's harness session was launched
 *   with the decisions-only briefing (checked first: it's what the agent was told);
 * - "orchestrator": the orchestrator flag is on and the thread runs in an orchestrator workspace,
 *   has managed workers, or (a plain chat that already orchestrates) has decisions.
 * A managed worker never takes fences: its decisions go to the top orchestrator through the API.
 */
export function decisionModeOf(threadId: string): DecisionMode | null {
  const orchOn = orchestratorEnabled();
  const sessOn = sessionDecisionsEnabled();
  if (!orchOn && !sessOn) return null;
  const thread = getThread(threadId);
  if (!thread) return null;
  const db = getDb();
  if (isManagedWorker(threadId)) return null;
  // What the pane was briefed for wins: a decision-card chat stays one when the orchestrator flag comes on later.
  if (sessOn && db.prepare("SELECT 1 FROM agent_sessions WHERE thread_id = ? AND decision_mode = ?").get(threadId, SESSION_DECISION_MODE)) return "session";
  if (orchOn) {
    if (thread.workspace_id && workspaceIsOrchestrator(getWorkspace(thread.workspace_id))) return "orchestrator";
    if (db.prepare("SELECT 1 FROM orchestrator_workers WHERE orchestrator_thread_id = ? LIMIT 1").get(threadId)) return "orchestrator";
  }
  if (orchOn && db.prepare("SELECT 1 FROM orchestrator_decisions WHERE thread_id = ? LIMIT 1").get(threadId)) return "orchestrator";
  return null;
}

/** Whether ```decision fences in this thread's replies become decision cards. */
export function threadTakesDecisionFences(threadId: string): boolean {
  return decisionModeOf(threadId) !== null;
}

/**
 * Whether the decision API serves this thread: anything the orchestrator flag serves today, or,
 * with only the session flag on, a session-decisions chat.
 */
export function threadServesDecisions(threadId: string): boolean {
  if (orchestratorEnabled()) return true;
  return decisionModeOf(threadId) === "session";
}

/** 404 unless the decision API serves this thread (see threadServesDecisions). */
export function threadDecisionsOffResponse(threadId: string): Response | null {
  return decisionsEnabled() && threadServesDecisions(threadId) ? null : Response.json({ error: "Not found" }, { status: 404 });
}

/** 404 unless the decision API serves the thread this decision belongs to; an unknown id passes through to the route's own 404. */
export function decisionOffResponse(decisionId: string): Response | null {
  if (!decisionsEnabled()) return Response.json({ error: "Not found" }, { status: 404 });
  if (orchestratorEnabled()) return null;
  const row = getDb().prepare("SELECT thread_id FROM orchestrator_decisions WHERE id = ?").get(decisionId) as { thread_id: string } | undefined;
  return !row || threadServesDecisions(row.thread_id) ? null : Response.json({ error: "Not found" }, { status: 404 });
}
