/**
 * Pure inbox rules shared by the server (lib/inbox.ts) and the web client.
 * No imports, so tests load it directly.
 */

const PREVIEW_MAX = 160;

/** One-line plain-text preview of a message's text parts. */
export function messagePreview(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const text = parts
    .filter((p): p is { type: string; text: string } => !!p && typeof p === "object" && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string")
    .map((p) => p.text)
    .join(" ");
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > PREVIEW_MAX ? `${plain.slice(0, PREVIEW_MAX - 1).trimEnd()}…` : plain;
}

/** Preview for a session kept working only by its background shells or tasks. */
export function shellsPreview(shells: number, harness?: string | null, taskLabel?: string | null): string {
  const label = taskLabel?.trim();
  if (shells === 1 && label) return `Running in background · ${label}`;
  const noun = harness === "agy" ? "background task" : "shell";
  return `Waiting on ${shells} ${noun}${shells === 1 ? "" : "s"}`;
}

/** App-written transcript markers (checkpoint, clear, interrupted) are never a chat's preview. */
export function isInboxMarker(role: string, preview: string): boolean {
  return role === "user" && preview.startsWith("[Context:");
}

/** Preview for the newest real message among `rows` (newest first). */
export function pickPreview(rows: Array<{ role: string; parts: string }>): { preview: string; role: string | null } {
  for (const row of rows) {
    let preview = "";
    try { preview = messagePreview(JSON.parse(row.parts)); } catch { continue; }
    if (!isInboxMarker(row.role, preview)) return { preview, role: row.role };
  }
  return { preview: "", role: null };
}

export type MarkFields = {
  last_reply_at: string | null;
  seen_at: string | null;
  unread: number | null;
  archived_at: string | null;
  pinned_at?: string | null;
};

/** SQLite datetime('now') and strftime('%f') stamps compare correctly as text once normalized. */
function stamp(value: string | null): string | null {
  return value ? value.replace("T", " ").replace(/Z$/, "") : null;
}

/** Unread: forced by the user, or the agent replied after the user last looked. */
export function isUnread(row: Pick<MarkFields, "last_reply_at" | "seen_at" | "unread">): boolean {
  if (row.unread) return true;
  const reply = stamp(row.last_reply_at);
  if (!reply) return false;
  const seen = stamp(row.seen_at);
  return !seen || reply > seen;
}

/** Archive hides a thread until the agent replies again. */
export function isArchived(row: Pick<MarkFields, "last_reply_at" | "archived_at">): boolean {
  const archived = stamp(row.archived_at);
  if (!archived) return false;
  const reply = stamp(row.last_reply_at);
  return !reply || reply <= archived;
}

// ─── Client sectioning ───

export type InboxItem = {
  id: string;
  title: string;
  updatedAt: string;
  starred: boolean;
  projectId: string | null;
  agentId: string | null;
  workspaceId: string | null;
  preview: string;
  lastRole: "user" | "assistant" | null;
  /** Model behind the latest reply (or the chat's pinned model). */
  model: string | null;
  unread: boolean;
  archived: boolean;
  working: boolean;
  /** A harness session waiting on the user. */
  blocked?: boolean;
  /** Harness for session chats (claude, codex, pi, shell). */
  harness?: string | null;
  /** Display name of the session's model. */
  sessionModel?: string | null;
  /** The chat's harness session is still running (archiving it ends the session). */
  sessionOpen?: boolean;
  /** When the running turn started (ms), so Working queues by send order. */
  workingSince?: number | null;
  /** When the agent last posted something mid-turn (ms); the avatar outline pulses on a change. */
  activityAt?: number | null;
  /** Pinned to the top of the inbox (stays above Blocked / Needs you / Working / Older). */
  pinned?: boolean;
  /** When the thread was pinned, for stable ordering inside Pinned. */
  pinnedAt?: string | null;
  /** Open orchestrator decisions waiting on the user for this thread. */
  pendingDecisions?: number;
  /** A decision-card agent chat (orchestrator.session_decisions). */
  decisionCards?: boolean;
  /** Active (non-archived) worker threads managed by this orchestrator thread. */
  managedWorkers?: number;
  /** Marked private: team readers (chat.team_read) can't open it. */
  isPrivate?: boolean;
  /** A worker its open orchestrator session is handling: never in Needs you or Blocked. */
  managed?: boolean;
  /** Runs in an Orchestrator workspace (orchestrator flag on): an icon marks it in front of the title. */
  orchestrator?: boolean;
};

export type InboxFilter = {
  query?: string;
  chip?: "all" | "unread" | "starred" | "archived";
  projectId?: string | null;
  agentId?: string | null;
  workspaceId?: string | null;
};

export type InboxSectionId = "pinned" | "blocked" | "needs" | "working" | "recent" | "older" | "archived";

export type InboxSection = { id: InboxSectionId; label: string; items: InboxItem[] };

export const SECTION_LABELS: Record<InboxSectionId, string> = {
  pinned: "Pinned",
  blocked: "Blocked",
  needs: "Needs you",
  working: "Working",
  recent: "Recent",
  older: "Older",
  archived: "Archived",
};

/** Chats active this many days back stay in Recent; anything older folds into Older. */
export const RECENT_DAYS = 3;

/** Unstarred Recent rows quieter than this fade. */
export const FRESH_MS = 2 * 60 * 60 * 1000;

/** Past FRESH_MS since the last update, and not starred. */
export function isStale(item: Pick<InboxItem, "updatedAt" | "starred">, now = Date.now()): boolean {
  const t = parseStamp(item.updatedAt);
  return !item.starred && t > 0 && now - t > FRESH_MS;
}

/** Parse a SQLite UTC stamp ("YYYY-MM-DD HH:MM:SS[.fff]") or an ISO string. */
export function parseStamp(value: string): number {
  const iso = /^\d{4}-\d{2}-\d{2} /.test(value) ? `${value.replace(" ", "T")}Z` : value;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
}

export function matchesFilter(item: InboxItem, filter: InboxFilter): boolean {
  const chip = filter.chip ?? "all";
  const searching = !!filter.query?.trim();
  // A search finds archived chats too (they get their own section); browsing hides them.
  if (chip === "archived" ? !item.archived : item.archived && !(searching && chip === "all")) return false;
  if (chip === "unread" && !item.unread) return false;
  if (chip === "starred" && !item.starred) return false;
  if (filter.projectId && item.projectId !== filter.projectId) return false;
  if (filter.agentId && item.agentId !== filter.agentId) return false;
  if (filter.workspaceId && item.workspaceId !== filter.workspaceId) return false;
  const q = filter.query?.trim().toLowerCase();
  if (q && !item.title.toLowerCase().includes(q) && !item.preview.toLowerCase().includes(q)) return false;
  return true;
}

/** Sections that work like a queue: rows keep their place, newcomers join at the bottom. */
export const QUEUE_SECTIONS: ReadonlySet<InboxSectionId> = new Set(["blocked", "needs", "working"]);

/** The section an item belongs in right now, ignoring holds. */
export function sectionOf(item: InboxItem, filter: InboxFilter = {}, now = new Date()): InboxSectionId {
  if (item.archived && filter.chip !== "archived") return "archived";
  if (item.pinned && !item.archived) return "pinned";
  // The orchestrator is woken for a managed worker's block or reply; the worker waits quietly in Working / Recent.
  if (item.blocked) return item.managed ? "working" : "blocked";
  if (item.working) return "working";
  if (item.unread && !item.managed) return "needs";
  return parseStamp(item.updatedAt) >= now.getTime() - RECENT_DAYS * 86_400_000 ? "recent" : "older";
}

/** What the row's avatar outline shows; same precedence as sectionOf. */
export type AvatarState = "working" | "needs" | "blocked" | null;

export function avatarStateOf(item: Pick<InboxItem, "blocked" | "working" | "unread" | "managed">): AvatarState {
  return item.blocked ? "blocked" : item.working ? "working" : item.unread && !item.managed ? "needs" : null;
}

/**
 * Remembers each chat's last avatar state across row remounts (a chat that
 * blocks moves to the Blocked section, which mounts a new row). `note` returns
 * true when a chat seen in another state has just become blocked.
 */
export function createBlockedTracker(): { note: (id: string, state: AvatarState) => boolean } {
  const last = new Map<string, AvatarState>();
  return {
    note(id, state) {
      const before = last.get(id);
      last.set(id, state);
      return state === "blocked" && before !== undefined && before !== "blocked";
    },
  };
}

/** When an item joined a queue section, before the client saw it happen: the turn start or the reply time. */
function joinedFallback(item: InboxItem, section: InboxSectionId): number {
  if (section === "working" && item.workingSince) return item.workingSince;
  return parseStamp(item.updatedAt);
}

export type SectionMemo = Map<string, { section: InboxSectionId; at: number }>;

/**
 * Remember when each item entered its current queue section, so the queue
 * order survives preview and timestamp churn. Returns a new map (the old one
 * is not changed); first sight of an item uses its own timestamps.
 */
export function trackSections(prev: SectionMemo, items: InboxItem[], seeded: boolean, filter: InboxFilter = {}, now = new Date(), hold: InboxHold | null = null): SectionMemo {
  const next: SectionMemo = new Map();
  for (const item of items) {
    const section = sectionOf(item, filter, now);
    const before = prev.get(item.id);
    // The held (open) chat keeps its slot while the hold stays in that section; it rejoins when the user moves on.
    const held = hold?.id === item.id && section !== "archived" && before?.section === hold.section;
    if (before && (before.section === section || held)) next.set(item.id, before);
    // Seen moving in while the page was open: it joined just now, at the back.
    else next.set(item.id, { section, at: seeded && before ? now.getTime() : joinedFallback(item, section) });
  }
  return next;
}

/** The open chat's section while it's open; `since` is when the user opened it (ms). */
export type InboxHold = { id: string; section: InboxSectionId; since: number };

/** How long the pointer has to be off the inbox (or the chat open, whichever is later) before the open chat may move up. */
export const HOLD_GRACE_MS = 3000;

const SECTION_ORDER: InboxSectionId[] = ["pinned", "blocked", "needs", "working", "recent", "older", "archived"];

/** Where the pointer is relative to the inbox: over it now, and when it last left (ms, 0 = never). */
export type InboxPointer = { inside: boolean; leftAt: number };

/**
 * The open chat's hold after this inbox update. Opening takes a hold on the
 * current section. It follows a move up (into Blocked, Needs you, or Working)
 * once the pointer has been off the inbox for HOLD_GRACE_MS, counted from
 * opening at the earliest, and never a move down. `recheckAt` is when a
 * waiting move up can go through (null while the pointer is over the inbox).
 */
export function nextHold(prev: InboxHold | null, item: InboxItem, now = new Date(), pointer: InboxPointer = { inside: false, leftAt: 0 }): { hold: InboxHold; recheckAt: number | null } {
  const section = sectionOf(item, {}, now);
  if (!prev || prev.id !== item.id) return { hold: { id: item.id, section, since: now.getTime() }, recheckAt: null };
  const movesUp = section !== "archived" && prev.section !== "archived" && SECTION_ORDER.indexOf(section) < SECTION_ORDER.indexOf(prev.section);
  if (!movesUp || pointer.inside) return { hold: prev, recheckAt: null };
  const ready = Math.max(prev.since, pointer.leftAt) + HOLD_GRACE_MS;
  return now.getTime() >= ready ? { hold: { ...prev, section }, recheckAt: null } : { hold: prev, recheckAt: ready };
}

export type SectionOptions = {
  /** When each item joined its queue section (from trackSections). */
  joined?: SectionMemo;
  /** The open chat stays in this section (see nextHold); archiving still moves it. */
  hold?: Pick<InboxHold, "id" | "section"> | null;
};

/**
 * Group items into fixed-order sections: Blocked, Needs you, Working, Recent
 * (a rolling RECENT_DAYS window, so a midnight doesn't fold last night's work), Older.
 * Blocked, Needs you, and Working are queues, oldest first; Recent and Older are
 * newest first. Starred items pin to the top of their section; empty sections
 * are dropped, except Older when nothing else is left.
 */
export function buildSections(items: InboxItem[], filter: InboxFilter = {}, now = new Date(), opts: SectionOptions = {}): InboxSection[] {
  const buckets: Record<InboxSectionId, InboxItem[]> = { pinned: [], blocked: [], needs: [], working: [], recent: [], older: [], archived: [] };
  const { joined, hold } = opts;
  for (const item of items) {
    if (!matchesFilter(item, filter)) continue;
    let section = sectionOf(item, filter, now);
    // Pinned items always stay at the top; never hold them in a lower section.
    if (hold && hold.id === item.id && section !== "archived" && section !== "pinned" && hold.section !== "archived" && hold.section !== "pinned") section = hold.section;
    buckets[section].push(item);
  }
  const order = SECTION_ORDER;
  const joinedAt = (item: InboxItem, id: InboxSectionId) => {
    const memo = joined?.get(item.id);
    return memo && memo.section === id ? memo.at : joinedFallback(item, id);
  };
  return order
    .map((id) => ({
      id,
      label: SECTION_LABELS[id],
      items: buckets[id].sort((a, b) => {
        if (id === "pinned") {
          const ap = a.pinnedAt ? parseStamp(a.pinnedAt) : 0;
          const bp = b.pinnedAt ? parseStamp(b.pinnedAt) : 0;
          if (ap !== bp) return ap - bp;
          return parseStamp(b.updatedAt) - parseStamp(a.updatedAt);
        }
        if (a.starred !== b.starred) return a.starred ? -1 : 1;
        if (QUEUE_SECTIONS.has(id)) return joinedAt(a, id) - joinedAt(b, id) || a.id.localeCompare(b.id);
        return parseStamp(b.updatedAt) - parseStamp(a.updatedAt);
      }),
    }))
    .filter((s) => s.items.length > 0);
}

// ─── Waiting on the person ───

/** In Blocked or Needs you by sectionOf's rule, pinned or not. */
export function waitsOnYou(item: Pick<InboxItem, "archived" | "managed" | "blocked" | "working" | "unread">): boolean {
  if (item.archived || item.managed) return false;
  return !!item.blocked || (!item.working && item.unread);
}

/**
 * Things waiting on the person, for the app icon badge and the tab title:
 * each open decision card, plus each Blocked or Needs you chat that its own
 * cards don't already count.
 */
export function waitingCount(items: Array<Pick<InboxItem, "archived" | "managed" | "blocked" | "working" | "unread" | "pendingDecisions">>): number {
  let n = 0;
  for (const item of items) {
    if (item.archived) continue;
    n += Math.max(item.pendingDecisions ?? 0, waitsOnYou(item) ? 1 : 0);
  }
  return n;
}

type AttentionFields = { archived: boolean; blocked?: boolean; managed?: boolean; pendingDecisions?: number };

/** What newly needs the person between two versions of a chat's inbox row: a new decision card, the chat entering Blocked, or nothing. */
export function attentionChange(before: AttentionFields | undefined, after: AttentionFields): "decision" | "blocked" | null {
  if (after.archived) return null;
  if ((after.pendingDecisions ?? 0) > (before?.pendingDecisions ?? 0)) return "decision";
  const wasBlocked = !!before?.blocked && !before.managed && !before.archived;
  if (!wasBlocked && after.blocked && !after.managed) return "blocked";
  return null;
}

/** Counts for the filter chips (ignores the chip itself, honors search and scope). */
export function chipCounts(items: InboxItem[], filter: InboxFilter = {}): Record<"all" | "unread" | "starred" | "archived", number> {
  const scoped = { ...filter };
  const count = (chip: InboxFilter["chip"]) => items.filter((i) => matchesFilter(i, { ...scoped, chip })).length;
  return { all: count("all"), unread: count("unread"), starred: count("starred"), archived: count("archived") };
}

// ─── Older fold ───

/** Rows the folded Older section shows on first open; each "Show more" adds INBOX_OLDER_PAGE. */
export const INBOX_OLDER_FIRST = 10;
export const INBOX_OLDER_PAGE = 50;

/**
 * What the Older section shows: nothing while folded (except the open chat,
 * pinned so it's never hidden), else its first `shown` rows. A search ignores
 * the fold, since matches are what was asked for.
 */
export function olderView(items: InboxItem[], opts: { open: boolean; shown: number; searching: boolean; activeId: string | null }): { open: boolean; pinned: InboxItem | null; items: InboxItem[]; left: number } {
  const open = opts.open || opts.searching;
  if (!open) {
    const pinned = opts.activeId ? items.find((i) => i.id === opts.activeId) ?? null : null;
    return { open, pinned, items: [], left: items.length };
  }
  const shown = items.slice(0, Math.max(opts.shown, opts.searching ? INBOX_OLDER_PAGE : 0));
  return { open, pinned: null, items: shown, left: items.length - shown.length };
}

/** At most one avatar pulse per this window, so a busy agent never twinkles. */
export const PULSE_GAP_MS = 6000;

/**
 * True when `next` is an update worth a pulse. `prev` is undefined before the
 * chat was watched while working (the first stamp is only a baseline, so a
 * reload doesn't animate), null when it was watched working with no update yet.
 */
export function isNewUpdate(prev: number | null | undefined, next: number | null | undefined): boolean {
  if (prev === undefined || !next) return false;
  return prev === null || next > prev;
}

/** How long to hold a pulse so it lands at least PULSE_GAP_MS after the last one. */
export function pulseDelay(lastPulse: number, now: number): number {
  return Math.max(0, lastPulse + PULSE_GAP_MS - now);
}

/** The part of an inbox row a chat list follows titles from. */
export type TitleRow = { title?: string | null; harness?: string | null; titleSmart?: boolean };

/**
 * Titles a chat list takes from inbox rows: the server's title whenever it
 * changes from the last one seen for that chat. `seen` carries that memory
 * between calls. A chat titled on the client (no session, no smart title) is
 * skipped the first time its row is seen and when the server says "New chat",
 * so a row read before the client's title lands can't undo it.
 */
export function followedTitles(rows: Iterable<[string, TitleRow]>, seen: Map<string, string | null>): Map<string, string> {
  const changed = new Map<string, string>();
  for (const [id, row] of rows) {
    const title = row.title ?? null;
    const known = seen.has(id);
    const prev = seen.get(id);
    seen.set(id, title);
    if (!title || title === prev) continue;
    if (!row.harness && !row.titleSmart && (!known || title === "New chat")) continue;
    changed.set(id, title);
  }
  return changed;
}
