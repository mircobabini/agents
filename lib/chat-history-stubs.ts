// Slim chat payloads: long threads carry many MB of tool outputs in message
// parts, and re-sending all of it every turn blows past the server's request
// body cap (Next's proxy buffer truncates at 10MB, breaking the thread). The
// client replaces already-persisted messages with {id, role, historyRef: true}
// stubs; the server rehydrates parts from the DB under the same message id.
// Shared by components/brew-chat-workspace.tsx and app/api/chat/route.ts.

export type SlimmableMessage = {
  id: string;
  role: string;
  parts?: unknown;
};

export type HistoryStubMessage = {
  id: string;
  role: string;
  historyRef: true;
};

const partsHashCache = new WeakMap<object, string>();

/** Cheap content fingerprint: "byteLength:djb2" over the serialized parts. */
export function hashMessageParts(parts: unknown): string {
  if (parts && typeof parts === "object") {
    const cached = partsHashCache.get(parts as object);
    if (cached) return cached;
  }
  const json = JSON.stringify(parts ?? []);
  let h = 5381;
  for (let i = 0; i < json.length; i++) h = ((h << 5) + h + json.charCodeAt(i)) | 0;
  const out = `${json.length}:${h}`;
  if (parts && typeof parts === "object") partsHashCache.set(parts as object, out);
  return out;
}

/** Serialized byte estimate recovered from a hashMessageParts fingerprint. */
export function hashedPartsSize(hash: string): number {
  return parseInt(hash, 10) || 0;
}

/**
 * Replace messages whose parts the DB has confirmed (per `acked`) with
 * historyRef stubs. The last message is always sent in full — it's the one
 * not in the DB yet.
 */
export function slimMessagesForSend<M extends SlimmableMessage>(
  messages: M[],
  acked: Map<string, string> | undefined,
): Array<M | HistoryStubMessage> {
  if (!acked || acked.size === 0) return messages;
  return messages.map((m, i) => {
    if (i === messages.length - 1) return m;
    if (acked.get(m.id) === hashMessageParts(m.parts)) {
      return { id: m.id, role: m.role, historyRef: true as const };
    }
    return m;
  });
}

/**
 * Server-side inverse of slimMessagesForSend: swap each historyRef stub's
 * role and parts back in from the DB rows. The DB row is authoritative for
 * BOTH — a stub's client-supplied role is never trusted (it could relabel
 * stored content as "system"). Stubs with no DB row keep whatever parts they
 * carried (normally none) so the turn still runs.
 */
export function rehydrateHistoryStubs<
  M extends { id?: string; role: string; parts?: unknown; historyRef?: boolean },
>(
  messages: M[],
  dbRowsById: Map<string, { role: string; parts: string }>,
): Array<M | SlimmableMessage> {
  return messages.map((m) => {
    if (!m.historyRef) return m;
    const row = m.id ? dbRowsById.get(m.id) : undefined;
    if (row !== undefined) {
      try {
        return { id: m.id as string, role: row.role, parts: JSON.parse(row.parts) };
      } catch {}
    }
    console.warn("[chat] historyRef stub has no DB parts", { id: m.id });
    return { ...m, parts: m.parts || [] };
  });
}

// ─── Client-side incremental persistence ───
// Tracks which message parts the DB has confirmed (threadId → messageId →
// parts hash) so the persist loop sends only deltas and the transport above
// can stub confirmed messages.

const persistedMessageHashes = new Map<string, Map<string, string>>();

export function getPersistedHashes(threadId: string): Map<string, string> {
  let map = persistedMessageHashes.get(threadId);
  if (!map) {
    map = new Map();
    persistedMessageHashes.set(threadId, map);
  }
  return map;
}

export const PERSIST_BATCH_BYTES = 1_500_000;

export type PersistableMessage = { id: string; role: string; parts?: unknown };

/**
 * Upsert messages to the thread's DB transcript, sending only ones whose
 * parts changed since the last confirmed persist, in size-capped batches so
 * a single POST never approaches the server's request-body cap.
 */
export async function persistMessagesToDb(
  threadId: string,
  msgs: PersistableMessage[],
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const acked = getPersistedHashes(threadId);
  const dirty = msgs
    .map((m) => ({ id: m.id, role: m.role, parts: m.parts ?? [], hash: hashMessageParts(m.parts ?? []) }))
    .filter((m) => acked.get(m.id) !== m.hash);
  if (dirty.length === 0) return;
  let batch: typeof dirty = [];
  let batchBytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const res = await fetchImpl(`/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: batch.map(({ id, role, parts }) => ({ id, role, parts })) }),
    });
    if (res.ok) for (const m of batch) acked.set(m.id, m.hash);
    batch = [];
    batchBytes = 0;
  };
  for (const m of dirty) {
    const size = hashedPartsSize(m.hash);
    if (batch.length > 0 && batchBytes + size > PERSIST_BATCH_BYTES) await flush();
    batch.push(m);
    batchBytes += size;
  }
  await flush();
}

/** Record parts as DB-confirmed (used when messages load straight from the DB). */
export function ackPersistedMessages(threadId: string, msgs: PersistableMessage[]): void {
  const acked = getPersistedHashes(threadId);
  for (const m of msgs) acked.set(m.id, hashMessageParts(m.parts ?? []));
}
