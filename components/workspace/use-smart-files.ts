"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SmartFilesPayload } from "@/lib/smart-files-tree";

const POLL_MS = 6000;

/**
 * Polls `/api/threads/[id]/smart-files` while the Files view is visible.
 * Deduplicates unchanged payloads so the tree doesn't re-render on idle polls.
 */
export function useSmartFiles(threadId: string | null | undefined, enabled: boolean, refreshNonce = 0) {
  const [state, setState] = useState<{ threadId: string | null; json: string; data: SmartFilesPayload | null }>({
    threadId: null,
    json: "",
    data: null,
  });
  const [loading, setLoading] = useState(false);
  const [manualTick, setManualTick] = useState(0);
  const seqRef = useRef(0);

  const refresh = useCallback(() => setManualTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled || !threadId) return;
    let cancelled = false;

    const load = (quiet = false) => {
      if (quiet && document.visibilityState !== "visible") return;
      const mine = ++seqRef.current;
      if (!quiet) setLoading(true);
      fetch(`/api/threads/${encodeURIComponent(threadId)}/smart-files`)
        .then((r) => (r.ok ? r.json() : null))
        .then((payload: SmartFilesPayload | null) => {
          if (cancelled || mine !== seqRef.current || !payload) return;
          const json = JSON.stringify(payload);
          setState((prev) => (prev.threadId === threadId && prev.json === json ? prev : { threadId, json, data: payload }));
        })
        .catch(() => { /* next poll retries */ })
        .finally(() => {
          if (!cancelled && mine === seqRef.current) setLoading(false);
        });
    };

    const t = setTimeout(() => load(false), 0);
    const iv = setInterval(() => load(true), POLL_MS);
    const onFocus = () => load(true);
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      clearTimeout(t);
      clearInterval(iv);
      window.removeEventListener("focus", onFocus);
    };
  }, [threadId, enabled, refreshNonce, manualTick]);

  const data = enabled && threadId && state.threadId === threadId ? state.data : null;
  return { data, loading, refresh };
}
