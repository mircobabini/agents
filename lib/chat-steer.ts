// In-process steer registry for mid-loop nudges.
//
// Stranger Agents runs under `next start` as a single long-lived Node process, so
// module-level state is shared across requests. A chat request opens a channel
// keyed by its threadId while it streams; the /api/chat/steer endpoint pushes
// user nudges into that channel; the chat request's streamText `prepareStep`
// drains them before the next tool step and injects them as fresh user
// guidance. One active stream per thread (a thread can't stream two responses
// at once), so threadId is a safe key.

type SteerChannel = { steers: string[] };

const channels = new Map<string, SteerChannel>();

/** Open a steer channel for a streaming chat request. */
export function openSteerChannel(threadId: string): void {
  channels.set(threadId, { steers: [] });
}

/** Close the channel when the stream finishes/aborts/errors. */
export function closeSteerChannel(threadId: string): void {
  channels.delete(threadId);
}

/**
 * Push a nudge into the thread's active channel.
 * Returns false if no stream is currently open (caller should fall back to
 * sending the text as a normal message).
 */
export function pushSteer(threadId: string, text: string): boolean {
  const channel = channels.get(threadId);
  if (!channel) return false;
  const trimmed = text.trim();
  if (trimmed) channel.steers.push(trimmed);
  return true;
}

/** Drain and return all pending nudges for a thread (empties the buffer). */
export function drainSteer(threadId: string): string[] {
  const channel = channels.get(threadId);
  if (!channel || channel.steers.length === 0) return [];
  return channel.steers.splice(0, channel.steers.length);
}
