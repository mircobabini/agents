/**
 * Long pastes collapse to a "[Pasted text #N +L lines]" placeholder in the
 * composer and expand back to the full text on send.
 */
export const PASTE_CHAR_THRESHOLD = 800;
export const PASTE_LINE_THRESHOLD = 10;

// Placeholders are plain text: a typed "[Pasted text #N]" matching a stored id expands too.
const PLACEHOLDER_RE = /\[Pasted text #(\d+)(?: \+\d+ lines)?\]/g;

export function shouldCollapsePaste(text: string): boolean {
  return text.length > PASTE_CHAR_THRESHOLD || lineCount(text) > PASTE_LINE_THRESHOLD;
}

export function lineCount(text: string): number {
  return text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n").length;
}

export function pastePlaceholder(id: number, text: string): string {
  const lines = lineCount(text);
  return lines > 1 ? `[Pasted text #${id} +${lines} lines]` : `[Pasted text #${id}]`;
}

/** Ids of the placeholders present in the text. */
export function referencedPasteIds(text: string): Set<number> {
  return new Set([...text.matchAll(PLACEHOLDER_RE)].map((m) => Number(m[1])));
}

/** The id for the next paste: one past the highest stored. */
export function nextPasteId(pastes: ReadonlyMap<number, string>): number {
  return Math.max(0, ...pastes.keys()) + 1;
}

/** Replace placeholders with their stored text; unknown ids are left as typed. */
export function expandPastes(text: string, pastes: ReadonlyMap<number, string>): string {
  if (!pastes.size) return text;
  return text.replace(PLACEHOLDER_RE, (match, id: string) => pastes.get(Number(id)) ?? match);
}

/** A long text paste: store it in `pastes` under the next id and return its placeholder; null lets the paste through as typed text. */
export function collapsePaste(pastes: Map<number, string>, pasted: string): string | null {
  if (!pasted || !shouldCollapsePaste(pasted)) return null;
  const id = nextPasteId(pastes);
  pastes.set(id, pasted);
  return pastePlaceholder(id, pasted);
}
