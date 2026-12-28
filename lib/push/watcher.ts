/**
 * Sends Web Push for inbox changes that need the person: a new decision card,
 * a chat entering Blocked, a session chat entering Needs you. Listens on the
 * inbox bus only while push is ready and someone has a subscription. It is a
 * background listener, not a viewer, so the session watcher stays at its slow
 * cadence and a push lags a change by at most one slow poll.
 */
import { getBranding } from "@/config/branding.server";
import { getDb } from "@/lib/db";
import { subscribeInbox } from "@/lib/inbox-events";
import { listInboxStates, type InboxState } from "@/lib/inbox";
import { waitingCount } from "@/lib/inbox-state";
import { listDecisions } from "@/lib/orchestrator/store";
import { pushReady } from "@/lib/push/config";
import { isPresent } from "@/lib/push/presence";
import { pickPushFields, pushReason, type PushFields, type PushReason } from "@/lib/push/reason";
import { sendPush, type PushPayload } from "@/lib/push/send";
import { usersWithSubscriptions } from "@/lib/push/store";

/** Inbox writes come in bursts; changes are read once per batch. */
const BATCH_MS = 250;

type WatchState = {
  unsubscribe: () => void;
  memo: Map<string, PushFields>;
  users: Set<number>;
  pending: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
};

const g = globalThis as typeof globalThis & { __agentsPushWatch?: WatchState | null };

function stop(): void {
  const st = g.__agentsPushWatch;
  if (!st) return;
  st.unsubscribe();
  if (st.timer) clearTimeout(st.timer);
  g.__agentsPushWatch = null;
}

/** Start or stop listening to match the flag, the keys, and whether anyone has subscribed. */
export function ensurePushWatcher(): void {
  if (!pushReady()) { stop(); return; }
  const users = usersWithSubscriptions();
  if (!users.length) { stop(); return; }
  let st = g.__agentsPushWatch;
  if (!st) {
    const fresh: WatchState = { unsubscribe: () => {}, memo: new Map(), users: new Set(), pending: new Set(), timer: null };
    fresh.unsubscribe = subscribeInbox((threadId) => {
      fresh.pending.add(threadId);
      fresh.timer ??= setTimeout(() => { fresh.timer = null; void flush(fresh); }, BATCH_MS);
    }, { viewer: false });
    g.__agentsPushWatch = st = fresh;
  }
  const now = new Set(users);
  // Each newly subscribed person starts from their inbox as it is, so nothing already waiting pushes.
  for (const u of now) {
    if (st.users.has(u)) continue;
    for (const row of listInboxStates(u)) st.memo.set(row.id, pickPushFields(row));
    st.users.add(u);
  }
  for (const u of st.users) if (!now.has(u)) st.users.delete(u);
}

async function flush(st: WatchState): Promise<void> {
  if (!pushReady()) { stop(); return; }
  const ids = [...st.pending];
  st.pending.clear();
  const owners = new Map<number, string[]>();
  const ownerOf = getDb().prepare("SELECT user_id FROM threads WHERE id = ?");
  for (const id of ids) {
    const owner = (ownerOf.get(id) as { user_id: number } | undefined)?.user_id;
    if (owner === undefined || !st.users.has(owner)) continue;
    owners.set(owner, [...(owners.get(owner) ?? []), id]);
  }
  for (const [userId, threadIds] of owners) {
    for (const row of listInboxStates(userId, threadIds)) {
      const before = st.memo.get(row.id);
      st.memo.set(row.id, pickPushFields(row));
      const reason = pushReason(before, row);
      if (!reason || isPresent(userId)) continue;
      try {
        const { pruned } = await sendPush(userId, payloadFor(userId, row, reason));
        // The last subscription may have just been dropped.
        if (pruned) ensurePushWatcher();
      } catch (err) { console.warn("[push] send failed:", err instanceof Error ? err.message : err); }
      if (g.__agentsPushWatch !== st) return;
    }
  }
}

/**
 * The chat title for a lock screen, or null when it may be a slice of the
 * person's prompt: only a title they typed (a rename) or one the smart-titles
 * pass wrote is shown.
 */
export function lockScreenTitle(threadId: string): string | null {
  const t = getDb().prepare("SELECT title, title_manual, title_smart FROM threads WHERE id = ?").get(threadId) as
    { title: string | null; title_manual: number | null; title_smart: number | null } | undefined;
  if (!t?.title || t.title === "New chat") return null;
  return t.title_manual === 1 || (t.title_smart ?? 0) >= 1 ? t.title.slice(0, 80) : null;
}

/**
 * The chat title (or the app name, see lockScreenTitle) plus the card title or
 * "Needs you"; the tags match the open app's notifier so one replaces the other.
 */
export function payloadFor(userId: number, row: InboxState, reason: PushReason): PushPayload {
  const chatTitle = lockScreenTitle(row.id);
  const title = chatTitle ?? getBranding().appName;
  const badge = waitingCount(listInboxStates(userId));
  if (reason === "decision") {
    const card = listDecisions({ threadId: row.id, userId, status: "pending" }).filter((d) => !d.snoozed).reduce<{ id: string; title: string; createdAt: string } | null>((a, b) => (!a || b.createdAt > a.createdAt ? b : a), null);
    return {
      title,
      body: card?.title ? `Decision: ${card.title.slice(0, 120)}` : "Decision waiting",
      tag: card ? `decision-${card.id}` : `decision-${row.id}-${row.pendingDecisions}`,
      threadId: row.id,
      badge,
    };
  }
  const tag = reason === "blocked" ? `needs-${row.id}-${row.activityAt ?? row.lastReplyAt ?? ""}` : `reply-${row.id}-${row.lastReplyAt ?? ""}`;
  return { title, body: chatTitle ? "Needs you" : "A chat needs you", tag, threadId: row.id, badge };
}
