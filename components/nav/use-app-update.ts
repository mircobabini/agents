"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { currentBuildId, formatBuildId, isDifferentBuild } from "@/lib/app-version";

const HEALTH_CHECK_THROTTLE_MS = 30_000;
const SW_UPDATE_WAIT_MS = 400;

/** Best-effort service worker update check followed by a full page reload. */
export function reloadApp() {
  if (typeof window === "undefined") return;
  const sw = navigator.serviceWorker;
  const regPromise = sw?.getRegistration?.()
    .then((reg) => reg?.update())
    .catch(() => {});
  if (regPromise) {
    let controllerChanged = false;
    const onControllerChange = () => { controllerChanged = true; };
    sw?.addEventListener?.("controllerchange", onControllerChange);
    void Promise.race([regPromise, new Promise((resolve) => setTimeout(resolve, SW_UPDATE_WAIT_MS))])
      .finally(() => {
        sw?.removeEventListener?.("controllerchange", onControllerChange);
        if (!controllerChanged) window.location.reload();
      });
    return;
  }
  window.location.reload();
}

/**
 * Watches the live server build ID via inbox SSE snapshots and throttled
 * `/api/health` checks on tab resume / reconnect, exposing an Ember-style
 * update banner trigger when a newer deploy is live.
 */
export function useAppUpdate(opts: { enabled: boolean; serverBuildId: string | null }) {
  const { enabled, serverBuildId } = opts;
  const clientBuildId = currentBuildId();
  const isDev = process.env.NODE_ENV === "development";
  const [polledBuildId, setPolledBuildId] = useState<string | null>(null);
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);
  const lastCheckAtRef = useRef(0);
  const inFlightRef = useRef(false);

  useEffect(() => {
    if (!enabled || isDev || !clientBuildId || typeof window === "undefined") return;
    let cancelled = false;

    const checkHealth = (force = false) => {
      if (inFlightRef.current) return;
      const now = Date.now();
      if (!force && now - lastCheckAtRef.current < HEALTH_CHECK_THROTTLE_MS) return;
      lastCheckAtRef.current = now;
      inFlightRef.current = true;
      fetch("/api/health", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { build?: { sha?: string | null; timestamp?: string | null } } | null) => {
          if (cancelled || !data?.build) return;
          const nextId = formatBuildId(data.build.sha, data.build.timestamp);
          if (nextId) setPolledBuildId(nextId);
        })
        .catch(() => {})
        .finally(() => {
          inFlightRef.current = false;
        });
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") checkHealth(false);
    };
    const onOnline = () => checkHealth(true);

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [enabled, isDev, clientBuildId]);

  const sseNewer = !isDev && isDifferentBuild(clientBuildId, serverBuildId) ? serverBuildId : null;
  const polledNewer = !isDev && isDifferentBuild(clientBuildId, polledBuildId) ? polledBuildId : null;
  const activeBuildId =
    (sseNewer && !dismissedIds.includes(sseNewer) ? sseNewer : null) ??
    (polledNewer && !dismissedIds.includes(polledNewer) ? polledNewer : null);
  const updateAvailable = !!(sseNewer || polledNewer);

  const dismiss = useCallback(() => {
    const ids = [sseNewer, polledNewer].filter((id): id is string => !!id);
    if (ids.length === 0) return;
    setDismissedIds((prev) => {
      const next = [...prev];
      for (const id of ids) {
        if (!next.includes(id)) next.push(id);
      }
      return next;
    });
  }, [sseNewer, polledNewer]);

  return {
    updateAvailable,
    visible: !!activeBuildId,
    dismiss,
    reload: reloadApp,
  };
}
