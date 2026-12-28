/**
 * How long a message to a harness session may be. Shared by the server and the composers,
 * so the composer can show the limit before sending instead of failing after.
 */

/** Longest message (and dialog answer) a session takes, in characters: a 10-minute dictation is ~15k. */
export const MAX_SESSION_MESSAGE_CHARS = 200_000;

/**
 * Longer than this (UTF-8 bytes) and a local session gets the message as a file plus a short
 * prompt pointing at it. herdr takes the paste as one argv argument and Linux caps one argument
 * at 128 KiB; 120k-byte pastes arrived intact in Claude Code, Codex, pi and agy (2026-12-04).
 */
export const INLINE_PROMPT_BYTES = 100_000;

/**
 * Remote herdr hosts (bin/herdr-host-agent.mjs) refuse any argument over 16 KiB characters and
 * have no file upload, so a remote session's message must fit in one paste.
 */
export const REMOTE_PROMPT_CHARS = 16_000;

/** Show the counter once a draft passes this share of the limit. */
export const COUNTER_FROM = 0.8;

/** @param {number} n */
export function formatCount(n) {
  return n.toLocaleString("en-US");
}

/** "Message is 212,345 characters; sessions take up to 200,000." */
export function tooLongText(size, max = MAX_SESSION_MESSAGE_CHARS, what = "Message") {
  return `${what} is ${formatCount(size)} characters; sessions take up to ${formatCount(max)}. Shorten it or split it into two messages.`;
}
