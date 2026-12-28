"use client";

/**
 * Session cache of recently opened chats (the raw GET /api/threads/:id
 * payload), so switching back is instant and a hover can prefetch. Callers
 * always revalidate after showing a cached copy.
 */
export type ThreadPayload = {
  thread?: Record<string, unknown>;
  messages?: Array<{ id: string; role: string; parts: string; usage?: string | null; created_at?: string }>;
  artifacts?: unknown[];
  attachments?: unknown[];
  access?: { readOnly?: boolean; ownerName?: string; readHold?: "private" | "admin_workspace" | null; private?: boolean; privateDefault?: boolean };
  session?: { harness: string } | null;
};

const MAX_ENTRIES = 15;
/** A prefetch skips threads fetched this recently. */
const FRESH_MS = 30_000;

const cache = new Map<string, { data: ThreadPayload; at: number }>();
/**
 * Chats whose last fetch was refused: 403 (someone else's chat, team reading off) or 404 (missing,
 * or held: private or in an admin-only workspace). Callers ignore a 404 for a chat of their own.
 */
const denied = new Set<string>();

export function wasDenied(id: string): boolean {
  return denied.has(id);
}
const inflight = new Map<string, Promise<ThreadPayload | null>>();

export function getCachedThread(id: string): ThreadPayload | null {
  const entry = cache.get(id);
  if (!entry) return null;
  // Refresh LRU position.
  cache.delete(id);
  cache.set(id, entry);
  return entry.data;
}

export function forgetThread(id: string): void {
  cache.delete(id);
}

function remember(id: string, data: ThreadPayload): void {
  cache.delete(id);
  cache.set(id, { data, at: Date.now() });
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
}

/** Fetch a thread, sharing any request already in flight for it. */
export function fetchThread(id: string): Promise<ThreadPayload | null> {
  const pending = inflight.get(id);
  if (pending) return pending;
  const request = fetch(`/api/threads/${encodeURIComponent(id)}`)
    .then((r) => {
      if (r.status === 403 || r.status === 404) { denied.add(id); cache.delete(id); } else if (r.ok) denied.delete(id);
      return r.ok ? (r.json() as Promise<ThreadPayload>) : null;
    })
    .then((data) => {
      if (data) remember(id, data);
      return data;
    })
    .catch(() => null)
    .finally(() => { inflight.delete(id); });
  inflight.set(id, request);
  return request;
}

/** Warm the cache for a chat the user is likely to open next. */
export function prefetchThread(id: string): void {
  const entry = cache.get(id);
  if (entry && Date.now() - entry.at < FRESH_MS) return;
  void fetchThread(id);
}
