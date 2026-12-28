/**
 * Messages a composer sent whose delivery the server hasn't confirmed, kept in user-scoped
 * localStorage until it does. Sending clears the composer and its saved draft, so without this a
 * send that fails while the chat is switched away, the page reloads, or new text is already in the
 * box would lose the message. Whatever is left here is offered back under the composer.
 */
import { userGet, userSet } from "./user-storage";

const STORAGE_KEY = "agents-unsent-messages";
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 50;
// Total text kept (characters; localStorage holds ~5 MB of UTF-16 per origin, shared with drafts and chats).
// The newest entry is always kept whatever its size: it is the one just sent.
export const MAX_STORED_CHARS = 1_000_000;

export type UnsentMessage = {
  id: string;
  /** The composer's draft key (sessionDraftKey for a session chat). */
  key: string;
  text: string;
  at: number;
  /** Why the send failed; absent while sending or when the page went away mid-send. */
  error?: string;
};

export type UnsentRow = UnsentMessage & { sending: boolean };

// Sends still running in this page. A stored entry not in here was cut off by a reload or a closed tab.
const inFlight = new Set<string>();
// Entries storage couldn't hold (quota): still shown and restorable for as long as this page lives.
const memoryOnly = new Map<string, UnsentMessage>();
const listeners = new Set<() => void>();
// Entries are ordered by `at`; two sends in the same millisecond must still keep their order.
let lastAt = 0;
function nextAt(): number {
  lastAt = Math.max(Date.now(), lastAt + 1);
  return lastAt;
}

function readAll(): UnsentMessage[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = userGet(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((m) => m && typeof m.id === "string" && typeof m.key === "string" && typeof m.text === "string") : [];
  } catch {
    return [];
  }
}

/** Oldest-first list trimmed to the age, count and size caps (the newest entry always stays). */
export function trimForStorage(list: UnsentMessage[], now = Date.now()): UnsentMessage[] {
  const kept = list.filter((m) => now - m.at < MAX_AGE_MS).slice(-MAX_ENTRIES);
  let total = kept.reduce((n, m) => n + m.text.length, 0);
  while (kept.length > 1 && total > MAX_STORED_CHARS) total -= kept.shift()!.text.length;
  return kept;
}

/**
 * Save the list, evicting the oldest entries while storage refuses it (quota). Returns the ids that
 * didn't fit, which stay in memory instead. Never throws.
 */
function writeAll(list: UnsentMessage[]): Set<string> {
  let kept = trimForStorage(list);
  const dropped = new Set(list.filter((m) => !kept.includes(m)).map((m) => m.id));
  for (;;) {
    let ok = false;
    try { ok = typeof window !== "undefined" && userSet(STORAGE_KEY, JSON.stringify(kept)); } catch { ok = false; }
    if (ok) break;
    if (!kept.length) break;
    dropped.add(kept.shift()!.id);
  }
  for (const m of list) {
    if (dropped.has(m.id)) memoryOnly.set(m.id, m);
    else memoryOnly.delete(m.id);
  }
  for (const fn of listeners) fn();
  return dropped;
}

function allEntries(): UnsentMessage[] {
  const stored = readAll();
  const ids = new Set(stored.map((m) => m.id));
  return [...stored, ...[...memoryOnly.values()].filter((m) => !ids.has(m.id))].sort((a, b) => a.at - b.at);
}

/**
 * Record a message before its request goes out. Returns false when storage couldn't keep it: the caller
 * must then leave the text in the composer (its draft) until the send is confirmed.
 */
export function beginSend(key: string, id: string, text: string): boolean {
  inFlight.add(id);
  const dropped = writeAll([...allEntries().filter((m) => m.id !== id), { id, key, text, at: nextAt() }]);
  return !dropped.has(id);
}

/** The server took it: forget it. */
export function sendSucceeded(id: string) {
  inFlight.delete(id);
  memoryOnly.delete(id);
  writeAll(allEntries().filter((m) => m.id !== id));
}

/**
 * The send failed: keep it, with the reason, until it is restored or discarded. `entry` puts the row back
 * when it isn't there (evicted, or never stored).
 */
export function sendFailed(id: string, error: string, entry?: { key: string; text: string }) {
  inFlight.delete(id);
  const list = allEntries();
  const found = list.some((m) => m.id === id);
  if (!found && (!entry || !entry.text)) { for (const fn of listeners) fn(); return; }
  writeAll(found ? list.map((m) => (m.id === id ? { ...m, error } : m)) : [...list, { id, key: entry!.key, text: entry!.text, at: nextAt(), error }]);
}

/** Drop it (restored into the composer, or discarded by the person). */
export function discardUnsent(id: string) {
  inFlight.delete(id);
  memoryOnly.delete(id);
  writeAll(allEntries().filter((m) => m.id !== id));
}

export function unsentFor(key: string): UnsentRow[] {
  return allEntries().filter((m) => m.key === key).map((m) => ({ ...m, sending: inFlight.has(m.id) }));
}

export function subscribeUnsent(fn: () => void): () => void {
  listeners.add(fn);
  // Another tab of the same person.
  const onStorage = (e: StorageEvent) => { if (e.key?.endsWith(STORAGE_KEY)) fn(); };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}
