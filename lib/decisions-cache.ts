/**
 * Client-side per-thread LRU cache for DecisionsPanel: keeps open decisions,
 * lazily loaded resolved decisions, resolved count, and workers so switching
 * back to an orchestrator or decision-card chat paints immediately.
 */

export type DecisionsCacheEntry<D = unknown, W = unknown> = {
  openItems: D[];
  resolvedItems: D[];
  resolvedLoaded: boolean;
  resolvedCount: number;
  workers: W[];
  fetchedAt: number;
};

export const DECISIONS_CACHE_MAX_ENTRIES = 25;

const cache = new Map<string, DecisionsCacheEntry>();
let activeUserKey: string | null = null;
let generation = 0;

/** Monotonic token incremented on every user/scope change or cache clear. */
export function getDecisionsCacheGeneration(): number {
  return generation;
}

const threadGen = new Map<string, number>();

/** Monotonic per-thread token incremented whenever a thread's decisions are evicted/denied. */
export function getDecisionsThreadGeneration(threadId: string): number {
  return threadGen.get(threadId) ?? 0;
}

function touchLru(threadId: string, entry: DecisionsCacheEntry): void {
  cache.delete(threadId);
  cache.set(threadId, entry);
  while (cache.size > DECISIONS_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function getCachedDecisions<D = unknown, W = unknown>(threadId: string): DecisionsCacheEntry<D, W> | null {
  const entry = cache.get(threadId);
  if (!entry) return null;
  touchLru(threadId, entry);
  return entry as DecisionsCacheEntry<D, W>;
}

export function setCachedDecisions<D = unknown, W = unknown>(
  threadId: string,
  patch: Partial<DecisionsCacheEntry<D, W>>,
  expectedGen?: number,
  expectedThreadGen?: number,
): DecisionsCacheEntry<D, W> | null {
  if (expectedGen !== undefined && expectedGen !== generation) return null;
  if (expectedThreadGen !== undefined && expectedThreadGen !== (threadGen.get(threadId) ?? 0)) return null;
  const prev = cache.get(threadId);
  const next: DecisionsCacheEntry = {
    openItems: prev?.openItems ?? [],
    resolvedItems: prev?.resolvedItems ?? [],
    resolvedLoaded: prev?.resolvedLoaded ?? false,
    resolvedCount: prev?.resolvedCount ?? 0,
    workers: prev?.workers ?? [],
    fetchedAt: prev?.fetchedAt ?? 0,
    ...patch,
  };
  touchLru(threadId, next);
  return next as DecisionsCacheEntry<D, W>;
}

/**
 * Synchronously apply an `status=open` + workers refresh to the decisions cache,
 * invalidating cached resolved history whenever `resolvedCount` changes while
 * viewing the Open tab. Returns null if `expectedGen` or `expectedThreadGen` is stale.
 */
export function applyOpenDecisionsUpdate<D = unknown, W = unknown>(
  threadId: string,
  update: {
    openItems?: D[];
    resolvedCount?: number;
    workers?: W[];
    tab?: "open" | "resolved";
    fetchedAt?: number;
  },
  expectedGen?: number,
  expectedThreadGen?: number,
): { entry: DecisionsCacheEntry<D, W>; resolvedInvalidated: boolean } | null {
  if (expectedGen !== undefined && expectedGen !== generation) return null;
  if (expectedThreadGen !== undefined && expectedThreadGen !== (threadGen.get(threadId) ?? 0)) return null;
  const prev = cache.get(threadId) as DecisionsCacheEntry<D, W> | undefined;
  const prevResolvedCount = prev?.resolvedCount ?? 0;
  const prevResolvedLoaded = prev?.resolvedLoaded ?? false;
  const nextResolvedCount = typeof update.resolvedCount === "number" ? update.resolvedCount : prevResolvedCount;
  const resolvedInvalidated = prevResolvedLoaded
    && typeof update.resolvedCount === "number"
    && nextResolvedCount !== prevResolvedCount
    && update.tab !== "resolved";
  const next: DecisionsCacheEntry<D, W> = {
    openItems: update.openItems ?? prev?.openItems ?? [],
    resolvedItems: resolvedInvalidated ? [] : (prev?.resolvedItems ?? []),
    resolvedLoaded: resolvedInvalidated ? false : prevResolvedLoaded,
    resolvedCount: nextResolvedCount,
    workers: update.workers ?? prev?.workers ?? [],
    fetchedAt: update.fetchedAt ?? Date.now(),
  };
  touchLru(threadId, next);
  return { entry: next, resolvedInvalidated };
}

export function forgetDecisions(threadId: string): void {
  cache.delete(threadId);
  threadGen.set(threadId, (threadGen.get(threadId) ?? 0) + 1);
}

export function clearDecisionsCache(): void {
  generation += 1;
  cache.clear();
  threadGen.clear();
}

/** Evict cached decisions whenever the signed-in user or access scope changes. */
export function setDecisionsCacheUser(scopeKey: string | null): void {
  if (activeUserKey === scopeKey) return;
  activeUserKey = scopeKey;
  clearDecisionsCache();
}
