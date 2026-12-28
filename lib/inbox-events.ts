/**
 * In-process "this thread's inbox row may have changed" bus. Writers publish a
 * thread id; /api/inbox/stream subscribers re-read only those rows. No imports,
 * so any lib module can publish without pulling in the db layer.
 *
 * Single-process by design: every thread write (chat route, job completion,
 * marks) runs inside the web app's server.
 */
type Listener = (threadId: string) => void;

const g = globalThis as typeof globalThis & { __agentsInboxListeners?: Set<Listener>; __agentsInboxViewers?: Set<Listener> };
const listeners = (g.__agentsInboxListeners ??= new Set<Listener>());
// The subset of listeners that are a person looking at the inbox (an open stream).
const viewers = (g.__agentsInboxViewers ??= new Set<Listener>());

export function publishInboxChange(threadId: string): void {
  for (const listener of listeners) {
    try { listener(threadId); } catch { /* one bad subscriber must not block the rest */ }
  }
}

/** Open inbox streams (viewers only); background work can slow down when nobody's watching. */
export function subscriberCount(): number {
  return viewers.size;
}

/** All listeners, background ones (push) included. */
export function listenerCount(): number {
  return listeners.size;
}

/** `viewer: false` hears changes without counting as someone watching (push notifications). */
export function subscribeInbox(listener: Listener, opts: { viewer?: boolean } = {}): () => void {
  listeners.add(listener);
  if (opts.viewer !== false) viewers.add(listener);
  return () => { listeners.delete(listener); viewers.delete(listener); };
}
