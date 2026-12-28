import { normalizeAttachment } from "./files.js";

// Only wording that points at an actual file: a hint costs up to a 6s settle, so bare
// "docs"/"card"/"brain" (docs links, billing cards) must not match.
export const FILE_HINT = new RegExp(String.raw`\b(?:attach(?:ed|ment|ments|ing)?|upload(?:ed|s|ing)?|screenshots?|pdfs?|docx?|pptx?|xlsx?|spreadsheets?|slide\s*decks?|(?:this|these|that|my)\s+(?:files?|documents?|images?|decks?)|(?:this|these)\s+(?:docs?|cards?))\b`, "i");

/** Same-author files adjacent to a real or timestamp-only anchor, oldest first. */
export function adjacentFiles(messages, anchor, { botId, backwardMs = 300_000, forwardMs = 30_000 } = {}) {
  if (!anchor || !Number.isFinite(anchor.ts)) return [];
  const ordered = messages.filter((m) => Number.isFinite(m.ts)).slice().sort((a, b) => a.ts - b.ts);
  let index = ordered.findIndex((m) => m.id === anchor.id);
  if (index < 0) {
    index = ordered.findIndex((m) => m.ts > anchor.ts);
    if (index < 0) index = ordered.length;
    ordered.splice(index, 0, anchor);
  }
  const files = [];
  for (const direction of [-1, 1]) {
    for (let i = index + direction; i >= 0 && i < ordered.length; i += direction) {
      const message = ordered[i];
      if (Math.abs(message.ts - anchor.ts) > (direction < 0 ? backwardMs : forwardMs)) break;
      if (message.bot_id || message.user === botId) break;
      if (message.user !== anchor.user) continue;
      if (message.rawAttachment) files.push(message);
      else if (message.plain?.trim()) break;
    }
  }
  return files.sort((a, b) => a.ts - b.ts);
}

/** Keep newer files at the cap, with files on the current message taking priority. */
export function selectFiles(messages, own, origin, cap = 4, ownTs = Infinity) {
  const entries = [...messages.map((m) => ({ raw: m.rawAttachment, ts: m.ts, own: false })),
    ...own.map((raw) => ({ raw, ts: ownTs, own: true }))];
  const files = entries.map((entry) => ({ ...entry, file: normalizeAttachment(entry.raw, origin) })).filter((entry) => entry.file);
  const unique = files.filter((entry, i) => files.findLastIndex((other) => other.file.url === entry.file.url) === i);
  return unique.sort((a, b) => Number(a.own) - Number(b.own) || a.ts - b.ts).slice(-cap)
    .sort((a, b) => a.ts - b.ts).map((entry) => entry.file);
}

export async function settleFiles(read, { initialMs = 1800, maxMs = 6000, pollMs = 400, hint = false,
  now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const start = now();
  let base = start;
  let window = hint ? maxMs : Math.min(initialMs, maxMs);
  let result;
  do {
    result = await read();
    // Time the window from the message itself, so one that was queued or watched for a
    // while does not pay a fresh settle on top of its age. A future ts (clock skew) is ignored.
    if (Number.isFinite(result.anchorTs) && result.anchorTs <= start) base = result.anchorTs;
    if (result.companion) window = maxMs;
    const remaining = base + window - now();
    if (remaining <= 0) return result;
    await sleep(Math.min(pollMs, remaining));
  } while (true);
}
