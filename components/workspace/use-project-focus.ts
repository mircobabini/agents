"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/** How often an open chat rechecks its project folders while the tab is visible and the pane is showing. */
const POLL_MS = 8000;

const sameDirs = (a: string[], b: string[]) => a.length === b.length && a.every((d, i) => d === b[i]);

/**
 * The project folders (lib/project-focus) a chat is working in, for the Files
 * view to follow. Only asks while `enabled` (the workspace pane is open on Files
 * or Changed): on `refreshNonce` (agent file writes) and every few seconds while
 * the tab is visible. "Show all files" dismisses the current set; a folder the
 * chat starts on afterwards brings focus back.
 */
export function useProjectFocus(threadId: string, enabled: boolean, refreshNonce: number): {
  dirs: string[];
  focused: boolean;
  showAll: () => void;
  refocus: () => void;
} {
  const [state, setState] = useState<{ threadId: string; dirs: string[] }>({ threadId: "", dirs: [] });
  const [dismissed, setDismissed] = useState<{ threadId: string; dirs: string[] } | null>(null);
  const seq = useRef(0);

  const load = useCallback(() => {
    if (!enabled || !threadId) return;
    const mine = ++seq.current;
    fetch(`/api/threads/${encodeURIComponent(threadId)}/workspace-changes?only=projects`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { projects?: unknown } | null) => {
        if (!d || mine !== seq.current) return;
        const dirs = Array.isArray(d?.projects) ? (d.projects as unknown[]).filter((p): p is string => typeof p === "string") : [];
        // Keep the array identity when nothing changed, so the tree doesn't refocus on every poll.
        setState((prev) => (prev.threadId === threadId && sameDirs(prev.dirs, dirs) ? prev : { threadId, dirs }));
      })
      .catch(() => {});
  }, [enabled, threadId]);

  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load, refreshNonce]);

  useEffect(() => {
    if (!enabled) return;
    const iv = setInterval(() => { if (document.visibilityState === "visible") load(); }, POLL_MS);
    return () => clearInterval(iv);
  }, [enabled, load]);

  // Last known folders stay while the pane is closed, so reopening it doesn't flash the full tree.
  const dirs = useMemo(() => state.threadId === threadId ? state.dirs : [], [state, threadId]);
  // Dismissed covers the set it was dismissed for; any folder outside it refocuses.
  const dismissedSet = dismissed?.threadId === threadId ? new Set(dismissed.dirs) : null;
  const focused = dirs.length > 0 && !(dismissedSet && dirs.every((d) => dismissedSet.has(d)));
  const showAll = useCallback(() => setDismissed({ threadId, dirs }), [threadId, dirs]);
  const refocus = useCallback(() => setDismissed(null), []);
  return { dirs, focused, showAll, refocus };
}
