/**
 * Long user messages in chat feeds show a short preview with "Show more".
 * Which messages qualify, and which ones the reader opened (by message id, so a
 * transcript refresh or remount doesn't fold them back up).
 */

/** Lines a collapsed message shows. */
export const USER_MESSAGE_PREVIEW_LINES = 6;
/** Longer than this many characters can wrap past the preview on a phone even without line breaks. */
export const USER_MESSAGE_COLLAPSE_CHARS = 240;
const MAX_REMEMBERED = 500;

/**
 * Whether a message may need collapsing: more line breaks than the preview shows, or enough
 * characters to wrap past it. The bubble still measures itself before offering the toggle.
 */
export function isLongUserMessage(text: string): boolean {
  const t = String(text ?? "").replace(/\s+$/, "");
  if (!t) return false;
  return t.split("\n").length > USER_MESSAGE_PREVIEW_LINES || t.length > USER_MESSAGE_COLLAPSE_CHARS;
}

const expanded = new Set<string>();

/** The handoff key between a sent message's pending bubble and its transcript turn: the thread plus its text, whitespace folded. */
export function sentMessageKey(threadId: string, text: string): string {
  return `${threadId}:sent:${String(text ?? "").replace(/\s+/g, " ").trim()}`;
}

export function isUserMessageExpanded(id: string | null | undefined): boolean {
  return !!id && expanded.has(id);
}

/**
 * Whether message `id` opens expanded. A choice left under `handoffKey` (by the pending bubble
 * this turn replaces) moves to `id` and is used up, so a later identical message doesn't inherit it.
 */
export function takeUserMessageExpanded(id: string | null | undefined, handoffKey?: string | null): boolean {
  if (isUserMessageExpanded(id)) return true;
  if (!isUserMessageExpanded(handoffKey)) return false;
  setUserMessageExpanded(handoffKey, false);
  setUserMessageExpanded(id, true);
  return true;
}

/** Remember (or forget) that the reader expanded message `id`; the oldest ids drop past 500. */
export function setUserMessageExpanded(id: string | null | undefined, on: boolean): void {
  if (!id) return;
  expanded.delete(id);
  if (!on) return;
  expanded.add(id);
  while (expanded.size > MAX_REMEMBERED) expanded.delete(expanded.values().next().value as string);
}

/** Test hook: forget every expanded message. */
export function resetExpandedUserMessages(): void {
  expanded.clear();
}
