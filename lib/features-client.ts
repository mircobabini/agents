"use client";

/**
 * Client view of feature flags (lib/features.ts). One fetch of /api/features
 * shared by every component; useFeatures() re-renders when it lands or after
 * refreshFeatures(). Until the first load, every feature reads as off, so
 * gated UI appears late rather than flashing in and out.
 */

import { useSyncExternalStore } from "react";
import type { FeatureStage } from "@/lib/feature-resolve";

export type ClientFeature = {
  id: string;
  label: string;
  description?: string;
  stage: FeatureStage;
  parent?: string;
  default: boolean;
  enabled: boolean;
  override: boolean | null;
};

type Snapshot = { loaded: boolean; features: ClientFeature[]; enabled: Set<string> };

let snapshot: Snapshot = { loaded: false, features: [], enabled: new Set() };
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(features: ClientFeature[]) {
  snapshot = { loaded: true, features, enabled: new Set(features.filter((f) => f.enabled).map((f) => f.id)) };
  for (const listener of listeners) listener();
}

export function refreshFeatures(): Promise<void> {
  inflight = fetch("/api/features")
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => { if (Array.isArray(data?.features)) publish(data.features); })
    .catch(() => {})
    .finally(() => { inflight = null; });
  return inflight;
}

/** Apply a server response (e.g. from PATCH) without refetching. */
export function setFeatures(features: ClientFeature[]) {
  publish(features);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!snapshot.loaded && !inflight) void refreshFeatures();
  return () => { listeners.delete(listener); };
}

const serverSnapshot: Snapshot = { loaded: false, features: [], enabled: new Set() };

export function useFeatures() {
  const snap = useSyncExternalStore(subscribe, () => snapshot, () => serverSnapshot);
  return {
    loaded: snap.loaded,
    features: snap.features,
    isEnabled: (id: string) => snap.enabled.has(id),
  };
}

/** Filter helper for hook-contributed items that may carry a `feature` id. */
export function featureAllows(item: { feature?: string }, isEnabled: (id: string) => boolean): boolean {
  return !item.feature || isEnabled(item.feature);
}
