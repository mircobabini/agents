/**
 * Pure decision helper for whether opening or updating a chat should attach to
 * the server-owned turn stream (`GET /api/chat/:id/stream`).
 */
export function shouldAttachChatTurn(opts: {
  isSessionThread: boolean;
  inboxLoaded: boolean;
  inboxRow: { working?: boolean; harness?: string | null } | undefined;
}): boolean {
  if (opts.isSessionThread || opts.inboxRow?.harness) return false;
  // Before inbox SSE loads, or when the thread is absent from the snapshot, attach opportunistically.
  if (!opts.inboxLoaded || !opts.inboxRow) return true;
  return Boolean(opts.inboxRow.working);
}
