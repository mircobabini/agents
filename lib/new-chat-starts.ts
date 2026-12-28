/**
 * What the inbox New button starts: the person's usual agent + workspace pairs.
 * Pure (no DOM, no node imports) so the button and its tests share it.
 *
 * Order of the default:
 * 1. A workspace an admin pinned as the New default (and the person can use)
 * 2. The pair active most in the last 48 hours (tie-broken by most recent)
 * 3. The most recently active pair in the last 90 days (when nothing was active in 48 hours)
 * 4. No-history fallback: the first usable non-orchestrator real workspace
 *
 * The dropdown's other choices remain ranked across the full 90-day window.
 */
import { readSessionsConfig, workspaceAcceptsAgent } from "./sessions/workspace-config";

export type StartWorkspace = {
  id: string;
  name: string;
  kind: "virtual" | "manifest" | "linked" | "managed";
  workspace_id?: string | null;
  root_path?: string | null;
  manifest_id?: string | null;
  agent_id?: string | null;
  sessions?: unknown;
};
export type StartAgent = { id: string; name: string };
export type StartThread = { agentId?: string | null; workspaceId?: string | null; updatedAt: string; readOnly?: boolean };

/** One New choice. `workspaceId` is what a new chat takes: a ready workspace id, a template's `manifest:` id, or null for Default. */
export type StartPair = { key: string; agentId: string | null; workspaceId: string | null; agentName: string; workspaceName: string; pinned?: boolean };

export const USUAL_PRIMARY_WINDOW_HOURS = 48;
export const USUAL_WINDOW_DAYS = 90;
export const USUAL_MAX_OTHERS = 4;

const wsKey = (w: StartWorkspace) => w.workspace_id ?? (w.kind === "virtual" ? "" : w.id);

function sessionsView(w: StartWorkspace) {
  return { kind: w.kind, root_path: w.root_path ?? null, meta: { sessions: w.sessions ?? undefined } };
}

/**
 * The workspace a chat's stored workspace id counts as: itself, or its template
 * for a managed instance (instances are short-lived; the template is what people pick).
 * Null when the workspace is gone or hidden from this person.
 */
function startWorkspaceFor(workspaceId: string | null | undefined, workspaces: StartWorkspace[]): StartWorkspace | null {
  const ws = workspaces.find((w) => wsKey(w) === (workspaceId ?? ""));
  if (!ws) return null;
  if (ws.kind !== "managed") return ws;
  return workspaces.find((w) => w.kind === "manifest" && (w.manifest_id === ws.manifest_id || w.id === `manifest:${ws.manifest_id}`)) ?? null;
}

export function usualStarts(opts: {
  threads: StartThread[];
  workspaces: StartWorkspace[];
  agents: StartAgent[];
  /** The person's selected agent: the fallback when they have no history. */
  fallbackAgentId: string | null;
  /** Orchestrator workspaces are ranked and pinnable, but skipped in the no-history fallback. */
  isOrchestrator?: (w: StartWorkspace) => boolean;
  now?: number;
}): { primary: StartPair | null; others: StartPair[] } {
  const { workspaces, agents } = opts;
  const agentName = (id: string | null) => agents.find((a) => a.id === id)?.name ?? "Agent";
  const usable = (w: StartWorkspace, agentId: string | null) =>
    w.kind !== "managed" && workspaceAcceptsAgent(w, agentId) && (agentId === null || agents.some((a) => a.id === agentId));
  const pair = (w: StartWorkspace, agentId: string | null, pinned = false): StartPair => {
    const id = w.kind === "virtual" ? null : (w.workspace_id ?? w.id);
    return { key: `${agentId ?? ""}|${id ?? ""}`, agentId, workspaceId: id, agentName: agentName(agentId), workspaceName: w.name, ...(pinned ? { pinned } : {}) };
  };

  // The person's selected agent (or the first one): what a chat with no stored agent ran as.
  const selected = opts.fallbackAgentId && agents.some((a) => a.id === opts.fallbackAgentId) ? opts.fallbackAgentId : (agents[0]?.id ?? null);

  // History: count each pair over 90 days (for dropdown) and 48 hours (for primary default).
  const nowMs = opts.now ?? Date.now();
  const since = nowMs - USUAL_WINDOW_DAYS * 86_400_000;
  const recentSince = nowMs - USUAL_PRIMARY_WINDOW_HOURS * 3_600_000;
  const tally = new Map<string, { pair: StartPair; count: number; last: number }>();
  const recentTally = new Map<string, { pair: StartPair; count: number; last: number }>();
  for (const t of opts.threads) {
    if (t.readOnly) continue;
    const at = Date.parse(t.updatedAt);
    if (!Number.isFinite(at) || at < since) continue;
    const ws = startWorkspaceFor(t.workspaceId, workspaces);
    // Older chats stored no agent; they ran as the selected agent, so they count (and are labeled) as it.
    const agentId = t.agentId ?? selected;
    if (!ws || !usable(ws, agentId)) continue;
    const p = pair(ws, agentId);
    const row = tally.get(p.key);
    if (row) { row.count += 1; row.last = Math.max(row.last, at); } else tally.set(p.key, { pair: p, count: 1, last: at });
    if (at >= recentSince) {
      const recent = recentTally.get(p.key);
      if (recent) { recent.count += 1; recent.last = Math.max(recent.last, at); } else recentTally.set(p.key, { pair: p, count: 1, last: at });
    }
  }
  const ranked = [...tally.values()].sort((a, b) => b.count - a.count || b.last - a.last).map((r) => r.pair);
  const recentRanked = [...recentTally.values()].sort((a, b) => b.count - a.count || b.last - a.last).map((r) => r.pair);
  const lastUsed = [...tally.values()].sort((a, b) => b.last - a.last || b.count - a.count)[0]?.pair ?? null;

  const pinnedWs = workspaces.find((w) => readSessionsConfig(sessionsView(w)).newChatDefault === true && !!w.agent_id && usable(w, w.agent_id ?? null));
  const pinned = pinnedWs ? pair(pinnedWs, pinnedWs.agent_id ?? null, true) : null;

  let primary: StartPair | null = pinned ?? recentRanked[0] ?? lastUsed ?? null;
  if (!primary) {
    // No history: the first real workspace they can use (the list comes most-used first; a
    // member's lists only the ones granted to them), as its bound agent or their selected one.
    // Limited Chat only when there is nothing else.
    const agentFor = (w: StartWorkspace) => w.agent_id ?? selected;
    const isOrch = (w: StartWorkspace) => opts.isOrchestrator?.(w) ?? false;
    const ws = workspaces.find((w) => w.kind !== "virtual" && !isOrch(w) && usable(w, agentFor(w)))
      ?? workspaces.find((w) => !isOrch(w) && usable(w, agentFor(w)));
    primary = ws ? pair(ws, agentFor(ws)) : null;
  }
  const others = ranked.filter((p) => p.key !== primary?.key).slice(0, USUAL_MAX_OTHERS);
  return { primary, others };
}

/** Button text for a pair: "Assistant · Workspace". */
export function startLabel(p: StartPair): string {
  return `${p.agentName} · ${p.workspaceName}`;
}
