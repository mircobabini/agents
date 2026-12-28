/** Terminal input as sent to POST /api/sessions/:id/input: key names and text runs. */
export type InputItem = string | { text: string };

const NAMED: Record<string, string> = {
  Enter: "Enter", Escape: "Escape", Backspace: "Backspace", Tab: "Tab",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  Delete: "Delete", Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
};

type KeyLike = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"> & { isComposing?: boolean };

/**
 * One keydown as terminal input, or null to leave it to the browser
 * (Cmd/Alt shortcuts, Ctrl+V paste, IME composition, keys the terminal can't take).
 */
export function keyToInput(e: KeyLike): InputItem | null {
  if (e.isComposing || e.metaKey) return null;
  // Option/AltGr characters (@ [ ] { } | \ ~ on many layouts; AltGr also sets ctrlKey) are text.
  // Alt with a plain letter or digit is a Meta shortcut, left to the browser.
  if (e.altKey) return e.key.length === 1 && !/^[a-z0-9]$/i.test(e.key) ? { text: e.key } : null;
  if (e.ctrlKey) {
    const k = e.key.toLowerCase();
    if (k === "v" || !/^[a-z]$/.test(k)) return null;
    return `C-${k}`;
  }
  if (e.key === "Tab" && e.shiftKey) return "S-Tab";
  if (NAMED[e.key]) return NAMED[e.key];
  if (e.key.length === 1) return { text: e.key };
  return null;
}

// Per-request limits of POST /api/sessions/:id/input (MAX_INPUT_ITEMS, MAX_INPUT_BYTES in herdr.js; 8000 characters stay under it).
export const INPUT_MAX_ITEMS = 64;
export const INPUT_MAX_TEXT = 8000;
const RUN_MAX = 4000;

/** Merge adjacent text runs so a burst of typing goes as one send-text; runs stay under 4000 characters. */
export function coalesceInput(items: InputItem[]): InputItem[] {
  const out: InputItem[] = [];
  for (const it of items) {
    if (typeof it === "string") { out.push(it); continue; }
    for (let i = 0; i < it.text.length; i += RUN_MAX) {
      const piece = it.text.slice(i, i + RUN_MAX);
      const last = out[out.length - 1];
      if (last && typeof last !== "string" && last.text.length + piece.length <= RUN_MAX) out[out.length - 1] = { text: last.text + piece };
      else out.push({ text: piece });
    }
  }
  return out;
}

/** Split input into in-order requests that each fit the input route's item and text limits. */
export function batchInput(items: InputItem[]): InputItem[][] {
  const batches: InputItem[][] = [];
  let cur: InputItem[] = [];
  let text = 0;
  for (const it of items) {
    const len = typeof it === "string" ? 0 : it.text.length;
    if (cur.length && (cur.length >= INPUT_MAX_ITEMS || text + len > INPUT_MAX_TEXT)) { batches.push(cur); cur = []; text = 0; }
    cur.push(it);
    text += len;
  }
  if (cur.length) batches.push(cur);
  return batches;
}
