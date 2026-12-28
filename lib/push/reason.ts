/** Which inbox changes send a push. Pure, so it can be tested without a push service. */
import { attentionChange } from "@/lib/inbox-state";

export type PushFields = {
  archived: boolean;
  unread: boolean;
  working: boolean;
  blocked?: boolean;
  managed?: boolean;
  pendingDecisions?: number;
  harness?: string | null;
};

export type PushReason = "decision" | "blocked" | "needs";

export function pickPushFields(row: PushFields): PushFields {
  const { archived, unread, working, blocked, managed, pendingDecisions, harness } = row;
  return { archived, unread, working, blocked, managed, pendingDecisions, harness };
}

/** A session chat with a reply waiting: Needs you, not blocked or handled by an orchestrator. */
function sessionNeedsYou(row: PushFields | undefined): boolean {
  return !!row && !!row.harness && !row.archived && !row.managed && !row.blocked && !row.working && row.unread;
}

/**
 * A new decision card, a chat entering Blocked, or a session chat entering
 * Needs you. Plain chat replies don't push; the open app's notifier covers them.
 */
export function pushReason(before: PushFields | undefined, after: PushFields): PushReason | null {
  const change = attentionChange(before, after);
  if (change) return change;
  return !sessionNeedsYou(before) && sessionNeedsYou(after) ? "needs" : null;
}
