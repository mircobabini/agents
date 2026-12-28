/**
 * Unsent composer text, kept per chat in user-scoped localStorage so switching
 * chats (or reloading) doesn't lose it. Cleared when the message is sent.
 */
import { userGet, userSet } from "./user-storage";
import { referencedPasteIds } from "./paste-chips";

const STORAGE_KEY = "agents-composer-drafts";
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_DRAFTS = 100;

// pastes: collapsed paste texts by placeholder id, only those the text still references.
type DraftMap = Record<string, { text: string; at: number; pastes?: Record<string, string> }>;

// Drafts storage refused (quota): kept for as long as this page lives, so a chat switch doesn't lose them.
const memoryOnly: DraftMap = {};

function readAll(): DraftMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = userGet(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeAll(map: DraftMap): boolean {
  const now = Date.now();
  // Drop stale drafts and keep only the newest MAX_DRAFTS.
  const kept = Object.entries(map)
    .filter(([, d]) => d && typeof d.text === "string" && d.text && now - d.at < MAX_AGE_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_DRAFTS);
  try {
    return userSet(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage unavailable: drafts just don't survive a switch.
    return false;
  }
}

export function loadDraft(key: string | null | undefined): string {
  if (!key) return "";
  return memoryOnly[key]?.text ?? readAll()[key]?.text ?? "";
}

// Chat ids with a non-blank draft. Session drafts (session:*) are a different slot.
export function draftThreadIds(): string[] {
  return Object.entries({ ...readAll(), ...memoryOnly })
    .filter(([key, d]) => !key.startsWith("session:") && typeof d?.text === "string" && d.text.trim())
    .map(([key]) => key);
}

export function loadDraftPastes(key: string | null | undefined): Map<number, string> {
  const pastes = key ? (memoryOnly[key] ?? readAll()[key])?.pastes : undefined;
  if (!pastes || typeof pastes !== "object") return new Map();
  return new Map(Object.entries(pastes).filter(([, v]) => typeof v === "string").map(([k, v]) => [Number(k), v]));
}

// Without `pastes`, the stored pastes the text still references are kept. Returns false when storage refused it.
export function saveDraft(key: string | null | undefined, text: string, pastes?: ReadonlyMap<number, string>): boolean {
  if (!key) return false;
  const map = readAll();
  const prev = memoryOnly[key] ?? map[key];
  delete memoryOnly[key];
  if (!text.trim()) {
    if (!(key in map)) return true;
    delete map[key];
    return writeAll(map);
  }
  const source = pastes ?? new Map(Object.entries(prev?.pastes ?? {}).map(([k, v]) => [Number(k), v]));
  const kept = [...referencedPasteIds(text)].filter((id) => source.has(id)).map((id) => [String(id), source.get(id) as string]);
  map[key] = kept.length ? { text, at: Date.now(), pastes: Object.fromEntries(kept) } : { text, at: Date.now() };
  if (writeAll(map)) return true;
  memoryOnly[key] = map[key];
  return false;
}

export function clearDraft(key: string | null | undefined) {
  saveDraft(key, "");
}

export const sessionDraftKey = (threadId: string) => `session:${threadId}`;
