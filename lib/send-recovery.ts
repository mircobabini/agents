/**
 * What a composer does with a message whose send failed. Shared by the session composer and the
 * new-session start, so neither ever overwrites text typed meanwhile or drops the failed message.
 */
export type FailedSendAction =
  /** The text never left the box (the outbox couldn't store it) and is still there: nothing to do. */
  | "nothing"
  /** The box is on screen and empty: put the message back in it. */
  | "restore"
  /** Anything else: keep it as a "Not sent" row (lib/unsent-messages). */
  | "row";

export function afterFailedSend(o: {
  /** The composer is still showing this chat. */
  onScreen: boolean;
  /** What the box holds now. */
  current: string;
  /** What was sent (as it was in the box). */
  sent: string;
  /** The outbox couldn't store it, so the box was left holding the text during the send. */
  keptInBox: boolean;
}): FailedSendAction {
  if (o.keptInBox && o.onScreen && o.current === o.sent) return "nothing";
  if (o.onScreen && !o.current.trim()) return "restore";
  return "row";
}
