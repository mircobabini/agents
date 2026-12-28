/**
 * Inbox state for web chat threads: per-user unread, archive, preview, model,
 * and whether a turn is running. Read-only; previews are kept by the message
 * writers in lib/db.ts. Sections are computed by the client (lib/inbox-state.ts).
 */
import { getDb } from "@/lib/db";
import { isFeatureEnabled } from "@/lib/features";
import { orchestratorEnabled, sessionDecisionsEnabled } from "@/lib/orchestrator/enabled";
import { getTurn, watchTurns } from "@/lib/chat-turns";
import { publishInboxChange } from "@/lib/inbox-events";
import { isArchived, isUnread, parseStamp, shellsPreview, type MarkFields } from "@/lib/inbox-state";
import { sessionLive } from "@/lib/sessions/watcher";
import { harnessCatalog, DEFAULT_SERVER } from "@/lib/sessions/herdr.js";
import { descendantWorkerIds } from "@/lib/orchestrator/links";
import { workspaceIsOrchestrator } from "@/lib/sessions/workspace-config";
import { countActiveWorkersByThread, countPendingDecisionsByThread, expireDecisionsForWorker, workerOrchestratorState, workersWithRecentBlockHandoff } from "@/lib/orchestrator/store";

/** What a session chat's harness is doing: ended, still reserving its pane, or the pane's last seen status. */
export type InboxSessionStatus = "starting" | "working" | "blocked" | "idle" | "unknown" | "ended";

/** Enough for a non-web client to find and open a session chat's live pane. */
export type InboxSession = {
  status: InboxSessionStatus;
  /** The harness's own session id (changes on /clear or /resume), when known. */
  nativeSessionId: string | null;
  /** herdr server the pane runs on ("default" unless the workspace names another). */
  herdrServer: string;
  /** herdr pane id while the session is running (pane ids are reused, so also check terminalId). */
  paneId: string | null;
  /** herdr's unique terminal id, stable across pane moves. */
  terminalId: string | null;
};

export type InboxState = {
  id: string;
  preview: string;
  /** The parsed working status line ("Thinking · 42s") while a session runs; null when none was parsed (never a reply). */
  liveLine: string | null;
  lastRole: "user" | "assistant" | null;
  lastReplyAt: string | null;
  /** Model that wrote the latest reply, else the chat's chosen model unless it is Auto. */
  model: string | null;
  unread: boolean;
  archived: boolean;
  working: boolean;
  /** A turn or the harness itself is running (not just its background shells). */
  running: boolean;
  /** Background shells still running in the session's pane; any keep the chat working. */
  shells: number;
  /** A harness session waiting on the user (permission prompt, question). */
  blocked: boolean;
  /** When the running chat turn started (ms). */
  workingSince: number | null;
  /** When the agent last posted mid-turn (ms): a chat turn's newest part, or a session transcript write. */
  activityAt: number | null;
  /** Harness for session chats (claude, codex, pi, shell); null for regular chats. */
  harness: string | null;
  /** Display name of the session's model (catalog label, else its id); null for regular chats. */
  sessionModel: string | null;
  /** Server-side title, so title changes made off the client (sessions) reach the list. */
  title: string | null;
  /** A harness session is still running for this chat. */
  sessionOpen: boolean;
  /** The chat this one's session moved to after a /clear or /new. */
  continuedIn: string | null;
  /** Thread's last update (any message), SQLite UTC stamp. */
  updatedAt: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  /** Live-session details for session chats; null for regular chats. */
  session: InboxSession | null;
  /** The title came from the smart-titles pass, so clients follow the server's title. */
  titleSmart: boolean;
  /** A project the smart-titles pass thinks fits better, until the user answers (chat.smart_titles). */
  projectSuggestion: { id: string; name: string } | null;
  /** Pinned to the top of the inbox. */
  pinned: boolean;
  pinnedAt: string | null;
  /** Open orchestrator decisions waiting on the user. */
  pendingDecisions: number;
  /** A decision-card agent chat (orchestrator.session_decisions): its agent files cards for the user. */
  decisionCards: boolean;
  /** Active managed worker chats linked to this orchestrator thread. */
  managedWorkers: number;
  /** A managed worker: kept out of Needs you, and out of Blocked while its open orchestrator was recently told. */
  managed: boolean;
  /**
   * An orchestrator chat: in an Orchestrator workspace and not itself a managed worker (workers often
   * run in the same workspace). Orchestrator flag only. Clients mark it with an icon before the title.
   */
  orchestrator: boolean;
};

export type InboxMarkAction = "seen" | "unread" | "archive" | "unarchive" | "pin" | "unpin";

type Row = MarkFields & {
  id: string;
  title: string | null;
  s_harness: string | null;
  s_model: string | null;
  s_closed: string | null;
  s_pane: string | null;
  s_next: string | null;
  s_native: string | null;
  s_server: string | null;
  s_terminal: string | null;
  s_status: string | null;
  s_cards: number | null;
  updated_at: string | null;
  workspace_id: string | null;
  workspace_name: string | null;
  workspace_kind: string | null;
  workspace_root: string | null;
  workspace_meta: string | null;
  is_worker: number | null;
  model: string | null;
  last_model: string | null;
  last_preview: string | null;
  last_role: string | null;
  project_id: string | null;
  title_smart: number | null;
  project_suggestion: string | null;
  project_suggestion_dismissed: number | null;
  suggested_project_name: string | null;
};

// A turn starting or finishing changes the row's "working" state.
const g = globalThis as typeof globalThis & { __agentsInboxTurnWatch?: boolean };
if (!g.__agentsInboxTurnWatch) {
  g.__agentsInboxTurnWatch = true;
  watchTurns(publishInboxChange);
}

const SELECT = `SELECT t.id, t.title, t.model, t.last_model, t.last_reply_at, t.last_preview, t.last_role, t.updated_at, t.workspace_id,
                       t.project_id, t.title_smart, t.project_suggestion, t.project_suggestion_dismissed, sp.name AS suggested_project_name,
                       w.name AS workspace_name, w.kind AS workspace_kind, w.root_path AS workspace_root, w.meta AS workspace_meta,
                       EXISTS (SELECT 1 FROM orchestrator_workers owk WHERE owk.worker_thread_id = t.id) AS is_worker,
                       m.seen_at, m.unread, m.archived_at, m.pinned_at,
                       s.harness AS s_harness, s.model AS s_model, s.closed_at AS s_closed, s.pane_id AS s_pane, s.continued_in AS s_next,
                       s.native_session_id AS s_native, s.herdr_server AS s_server, s.terminal_id AS s_terminal, s.last_status AS s_status,
                       (s.decision_mode = 'session' AND NOT EXISTS (SELECT 1 FROM orchestrator_workers ow WHERE ow.worker_thread_id = t.id)) AS s_cards
                  FROM threads t
                  LEFT JOIN thread_marks m ON m.thread_id = t.id AND m.user_id = ?
                  LEFT JOIN agent_sessions s ON s.thread_id = t.id
                  LEFT JOIN workspaces w ON w.id = t.workspace_id
                  LEFT JOIN projects sp ON sp.id = t.project_suggestion AND sp.user_id = t.user_id
                 WHERE t.user_id = ?`;

function sessionModelLabel(harness: string | null, model: string | null): string | null {
  if (!harness || !model) return null;
  try {
    return harnessCatalog().find((h) => h.id === harness)?.models.find((m: { id: string; label?: string }) => m.id === model)?.label || model;
  } catch {
    return model;
  }
}

/** The watcher's live status, else the last one it saved (the live map is empty after a restart). */
function sessionStatus(r: Row, live: string | null | undefined): InboxSessionStatus {
  if (r.s_closed) return "ended";
  if (!r.s_pane) return "starting";
  const status = live ?? r.s_status;
  if (status === "working" || status === "blocked" || status === "idle") return status;
  if (status === "done") return "idle";
  // Defensive: the watcher closes a vanished pane's row (closed_at) rather than storing "gone".
  return status === "gone" ? "ended" : "unknown";
}

function toSession(r: Row, live: string | null | undefined): InboxSession {
  const status = sessionStatus(r, live);
  return {
    status,
    nativeSessionId: r.s_native,
    herdrServer: r.s_server || DEFAULT_SERVER,
    paneId: status === "ended" || status === "starting" ? null : r.s_pane,
    terminalId: r.s_terminal,
  };
}

/** Live preview: the blocked question, else the live status line, else the background tasks/shells being waited on. */
function previewFor(pane: ReturnType<typeof sessionLive>, { blocked, running, shells, harness }: { blocked: boolean; running: boolean; shells: number; harness: string | null }): string | null {
  if (blocked) return pane?.dialog?.split("\n").find((l) => l.trim()) ?? null;
  if (running) return pane?.line ?? null;
  if (shells > 0) return shellsPreview(shells, harness, pane?.tasks?.[0]?.label ?? null);
  return null;
}

/** The pending wrong-project suggestion: flag on, not answered, project still exists, chat not already there. */
function projectSuggestionFor(r: Row, suggestionsOn: boolean): InboxState["projectSuggestion"] {
  if (!suggestionsOn || !r.project_suggestion || !r.suggested_project_name || r.project_suggestion_dismissed === 1) return null;
  if (r.project_suggestion === r.project_id) return null;
  return { id: r.project_suggestion, name: r.suggested_project_name };
}

function toState(
  r: Row,
  suggestionsOn: boolean,
  pendingByThread: Map<string, number>,
  workersByThread: Map<string, number>,
  openOrchWorkers: Set<string> = new Set(),
  workerCutoffs: Map<string, number> = new Map(),
  blockHandoffs: Set<string> = new Set(),
  cardsOn = false,
  orchestrator = false,
): InboxState {
  const turn = getTurn(r.id);
  const pane = r.s_harness && !r.s_closed ? sessionLive(r.id) : null;
  const running = (!!turn && !turn.done) || pane?.status === "working";
  const shells = pane?.shells ?? 0;
  const blocked = pane?.status === "blocked";
  // A finished turn with background shells (tests, deploys) is still waiting on them; blocked wins.
  const working = !blocked && (running || shells > 0);
  const livePreview = previewFor(pane, { blocked, running, shells, harness: r.s_harness });
  const archived = isArchived(r);
  const pinnedAt = r.pinned_at ?? null;
  const openOrch = openOrchWorkers.has(r.id);
  const cutoff = workerCutoffs.get(r.id) ?? null;
  const handledBeforeClose = !r.unread && cutoff !== null && (!r.last_reply_at || parseStamp(r.last_reply_at) <= cutoff);
  return {
    id: r.id,
    preview: livePreview || (r.last_preview ?? ""),
    liveLine: running && !blocked ? pane?.liveLine ?? null : null,
    lastRole: r.last_role === "user" || r.last_role === "assistant" ? r.last_role : null,
    lastReplyAt: r.last_reply_at,
    model: r.last_model ?? (r.model && r.model !== "auto" ? r.model : null),
    // Same rule as the web list: a reply isn't waiting on the user while the chat still works.
    unread: isUnread(r) && !working,
    archived,
    working,
    running,
    shells,
    blocked,
    workingSince: turn && !turn.done ? turn.startedAt : null,
    activityAt: (turn && !turn.done ? turn.activityAt || null : null) ?? pane?.activityAt ?? null,
    harness: r.s_harness,
    sessionModel: sessionModelLabel(r.s_harness, r.s_model),
    title: r.title,
    // A start still reserving its pane (pane_id '') has nothing to end yet.
    sessionOpen: !!r.s_harness && !r.s_closed && !!r.s_pane,
    continuedIn: r.s_next ?? null,
    updatedAt: r.updated_at,
    workspaceId: r.workspace_id,
    workspaceName: r.workspace_name,
    session: r.s_harness ? toSession(r, pane?.status) : null,
    titleSmart: (r.title_smart ?? 0) >= 1,
    projectSuggestion: projectSuggestionFor(r, suggestionsOn),
    pinned: !!pinnedAt && !archived,
    pinnedAt,
    pendingDecisions: pendingByThread.get(r.id) ?? 0,
    decisionCards: cardsOn && !!r.s_cards,
    managedWorkers: workersByThread.get(r.id) ?? 0,
    // Open orchestrators suppress Needs you (and Blocked while recently told); closed/archived ones suppress only pre-close replies, not post-close replies, explicit unread, or blocked workers.
    managed: !archived && (openOrch ? (!blocked || blockHandoffs.has(r.id)) : (!blocked && handledBeforeClose)),
    orchestrator,
  };
}

/** Inbox rows for the user's own threads, newest activity first; `ids` limits it to those threads. */
export function listInboxStates(userId: number, ids?: string[]): InboxState[] {
  if (ids && ids.length === 0) return [];
  const db = getDb();
  const rows = ids
    ? (db.prepare(`${SELECT} AND t.id IN (${ids.map(() => "?").join(",")})`).all(userId, userId, ...ids) as Row[])
    : (db.prepare(`${SELECT} ORDER BY COALESCE(t.last_reply_at, t.updated_at) DESC`).all(userId, userId) as Row[]);
  const suggestionsOn = isFeatureEnabled("chat.smart_titles") && isFeatureEnabled("projects");
  const orchestratorOn = orchestratorEnabled();
  const cardsOn = sessionDecisionsEnabled();
  // Decision counts come with either flag; with only the session flag, just decision-card session chats count.
  const pendingByThread = orchestratorOn
    ? countPendingDecisionsByThread(userId, ids)
    : cardsOn
      ? countPendingDecisionsByThread(userId, ids, { sessionChatsOnly: true })
      : new Map<string, number>();
  const workersByThread = orchestratorOn ? countActiveWorkersByThread(userId, ids) : new Map<string, number>();
  const orchState = orchestratorOn ? workerOrchestratorState(userId, ids) : { open: new Set<string>(), cutoffs: new Map<string, number>() };
  const blockHandoffs = orchestratorOn && orchState.open.size ? workersWithRecentBlockHandoff(userId, ids) : new Set<string>();
  // Workspace meta parses once per workspace, not per row.
  const orchWorkspaces = new Map<string, boolean>();
  const isOrchestrator = (r: Row): boolean => {
    if (!orchestratorOn || !r.workspace_id || r.is_worker) return false;
    let on = orchWorkspaces.get(r.workspace_id);
    if (on === undefined) {
      on = workspaceIsOrchestrator({ kind: r.workspace_kind, root_path: r.workspace_root, meta: r.workspace_meta });
      orchWorkspaces.set(r.workspace_id, on);
    }
    return on;
  };
  return rows.map((r) => toState(r, suggestionsOn, pendingByThread, workersByThread, orchState.open, orchState.cutoffs, blockHandoffs, cardsOn, isOrchestrator(r)));
}

/** Mark idle/finished unarchived child workers seen without touching working, blocked, or explicitly-unread rows. */
function markFinishedWorkersSeen(userId: number, workerIds: string[]): void {
  const idleIds = listInboxStates(userId, workerIds)
    .filter((s) => !s.archived && !s.working && !s.blocked && s.session?.status !== "working" && s.session?.status !== "blocked")
    .map((s) => s.id);
  if (idleIds.length === 0) return;
  const db = getDb();
  const ensureMark = db.prepare("INSERT INTO thread_marks (user_id, thread_id) VALUES (?, ?) ON CONFLICT DO NOTHING");
  const markSeen = db.prepare(
    "UPDATE thread_marks SET seen_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE user_id = ? AND thread_id = ? AND COALESCE(unread, 0) = 0",
  );
  db.transaction(() => {
    for (const id of idleIds) {
      ensureMark.run(userId, id);
      markSeen.run(userId, id);
    }
  })();
}

export function setInboxMark(userId: number, threadId: string, action: InboxMarkAction): void {
  const db = getDb();
  db.prepare("INSERT INTO thread_marks (user_id, thread_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(userId, threadId);
  const now = "strftime('%Y-%m-%d %H:%M:%f', 'now')";
  const sql = {
    seen: `UPDATE thread_marks SET seen_at = ${now}, unread = 0 WHERE user_id = ? AND thread_id = ?`,
    unread: "UPDATE thread_marks SET unread = 1 WHERE user_id = ? AND thread_id = ?",
    archive: `UPDATE thread_marks SET archived_at = ${now}, seen_at = ${now}, unread = 0, pinned_at = NULL WHERE user_id = ? AND thread_id = ?`,
    unarchive: "UPDATE thread_marks SET archived_at = NULL WHERE user_id = ? AND thread_id = ?",
    pin: `UPDATE thread_marks SET pinned_at = ${now}, archived_at = NULL WHERE user_id = ? AND thread_id = ?`,
    unpin: "UPDATE thread_marks SET pinned_at = NULL WHERE user_id = ? AND thread_id = ?",
  }[action];
  db.prepare(sql).run(userId, threadId);
  const workerIdsToPublish = (action === "archive" || action === "unarchive") && orchestratorEnabled()
    ? descendantWorkerIds(threadId, userId)
    : [];
  if (action === "archive") {
    expireDecisionsForWorker(threadId, userId);
    if (workerIdsToPublish.length > 0) markFinishedWorkersSeen(userId, workerIdsToPublish);
  }
  // Other tabs and devices pick the new seen/archive/pin state up from the stream.
  publishInboxChange(threadId);
  for (const wid of workerIdsToPublish) publishInboxChange(wid);
}
