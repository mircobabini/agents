/** A card's reply line on its own line, as the Chat button writes it; greedy, so titles may hold "):" or ") —". */
const REPLY_LINE_RE = /^\s*Re: Decision #\d+ \([^\n]*\)(?: —|:)[ \t]*\r?\n/;
/** A reply prefix typed inline with the answer ("Re: Decision #N (title) — text"). */
const REPLY_INLINE_RE = /^\s*Re: Decision #\d+ \([^\n]*?\)(?: —|:)[ \t]*/;

/** The draft without a leading reply to a card. */
function stripReply(draft: string, prefill: string): string {
  const own = prefill.trimEnd();
  const lead = draft.trimStart();
  if (lead.startsWith(own)) return lead.slice(own.length).replace(/^[ \t]*\r?\n?/, "");
  if (REPLY_LINE_RE.test(draft)) return draft.replace(REPLY_LINE_RE, "");
  return draft.replace(REPLY_INLINE_RE, "");
}

/**
 * The composer text after a decision card's Chat button: the card's reply line goes on top and
 * the unsent draft stays below it. A draft already replying to a card gets its prefix swapped.
 */
export function withDecisionReply(draft: string, prefill: string): string {
  const rest = stripReply(draft, prefill).replace(/^\s*\n/, "");
  if (!rest.trim()) return prefill;
  return `${prefill.trimEnd()}\n${rest}`;
}
