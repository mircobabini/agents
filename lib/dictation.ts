/** Pure helpers for composer dictation, shared by the client hook and its tests. */

// Chrome/Android/Firefox record webm/opus; Safari records mp4/aac. All are accepted by lib/transcribe.
const RECORDER_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

/** First MIME type the browser's MediaRecorder supports, or "" to let it choose. */
export function pickRecorderMimeType(isTypeSupported: (type: string) => boolean): string {
  return RECORDER_MIME_TYPES.find((t) => { try { return isTypeSupported(t); } catch { return false; } }) ?? "";
}

/** Insert dictated text over the selection, padding with spaces where it would touch other words. */
export function insertTranscript(value: string, text: string, start: number, end: number): { value: string; caret: number } {
  const s = Math.max(0, Math.min(start, value.length));
  const e = Math.max(s, Math.min(end, value.length));
  const before = value.slice(0, s);
  const after = value.slice(e);
  const clean = text.trim();
  if (!clean) return { value, caret: s };
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = after && !/^\s/.test(after) ? " " : "";
  const inserted = `${lead}${clean}${trail}`;
  return { value: before + inserted + after, caret: before.length + inserted.length };
}

/** Tracks an active or committed live-dictated utterance inside the composer textarea. */
export type LiveDictationSpan = {
  start: number;
  end: number;
  inserted: string;
  replaced: string;
  detached: boolean;
  /** Exact text that followed `end` when this span was last written, so post-detach appends land at the edited span's end. */
  afterContext?: string;
  /** Latest trimmed text applied directly inside this span. */
  lastRawText?: string;
  /** Complete utterance transcript seen so far (including pre-detach words), used to prevent duplication on repeated edits. */
  fullRawText?: string;
  /** When detached mid-utterance, stores the full raw utterance text already present before the user's edit. */
  detachedBaseText?: string;
};

/** Reconcile a live span against the latest textarea value, tracking unique index shifts and detaching if the user manually edited inside it. */
export function reconcileDictationSpan(value: string, span: LiveDictationSpan): LiveDictationSpan {
  if (span.detached) return span;
  if (span.start >= 0 && span.end <= value.length && value.slice(span.start, span.end) === span.inserted) {
    return span;
  }
  if (span.inserted.length > 0) {
    const first = value.indexOf(span.inserted);
    if (first !== -1 && value.indexOf(span.inserted, first + 1) === -1) {
      return {
        ...span,
        start: first,
        end: first + span.inserted.length,
        afterContext: value.slice(first + span.inserted.length),
      };
    }
  }
  return {
    ...span,
    detached: true,
    detachedBaseText: span.fullRawText ?? span.detachedBaseText ?? span.lastRawText ?? span.inserted.trim(),
  };
}

function normWord(w: string): string {
  return w.toLowerCase().replace(/^["'(]+|[.,!?;:"')]+$/g, "");
}

/** Extract only newly spoken trailing words beyond `baseText` after a user edited inside an active utterance. */
export function extractDetachedSuffix(baseText: string, incomingText: string): string {
  const base = baseText.trim();
  const incoming = incomingText.trim();
  if (!incoming) return "";
  if (!base) return incoming;

  const baseWords = base.split(/\s+/).filter(Boolean);
  const incWords = incoming.split(/\s+/).filter(Boolean);
  if (baseWords.length === 0) return incoming;
  if (incWords.length <= baseWords.length) return "";

  // 1. Anchor on the last 1-2 words of `baseWords` near `baseWords.length - 1` so prefix revisions still preserve trailing speech.
  const lastBase = normWord(baseWords[baseWords.length - 1]!);
  const prevBase = baseWords.length >= 2 ? normWord(baseWords[baseWords.length - 2]!) : "";
  const searchStart = Math.max(0, baseWords.length - 3);
  const searchEnd = Math.min(incWords.length - 1, baseWords.length + 2);
  if (prevBase && lastBase) {
    for (let i = Math.max(1, searchStart); i <= searchEnd; i++) {
      if (normWord(incWords[i]!) === lastBase && normWord(incWords[i - 1]!) === prevBase) {
        return incWords.slice(i + 1).join(" ").trim();
      }
    }
  }
  if (lastBase) {
    for (let i = searchStart; i <= searchEnd; i++) {
      if (normWord(incWords[i]!) === lastBase) {
        return incWords.slice(i + 1).join(" ").trim();
      }
    }
  }

  // 2. Fallback: the same streaming utterance grew past `baseWords.length`; keep only words beyond `baseWords.length`.
  return incWords.slice(baseWords.length).join(" ").trim();
}

/** Locate the end of a reconciled span (attached or detached) against the latest textarea value. */
export function resolveSpanAnchorEnd(value: string, span: LiveDictationSpan): number {
  const rec = reconcileDictationSpan(value, span);
  if (!rec.detached) return rec.end;
  return resolveDetachedAppendAnchor(value, rec);
}

/** Locate the end of an edited/detached span using its saved trailing context so continuations never land mid-word at the caret. */
function resolveDetachedAppendAnchor(value: string, span: LiveDictationSpan): number {
  const afterCtx = span.afterContext;
  if (afterCtx !== undefined) {
    if (afterCtx === "") return value.length;
    if (value.endsWith(afterCtx)) return Math.max(0, value.length - afterCtx.length);
    const idx = value.indexOf(afterCtx, Math.max(0, Math.min(span.start, value.length)));
    if (idx !== -1) return idx;
  }
  return Math.max(0, Math.min(span.end, value.length));
}

/**
 * Compute updated selection offsets after replacing `[rangeStart, rangeOldEnd)` with length `rangeNewEnd - rangeStart`.
 * Keeps the caret advancing ONLY when it was collapsed at the end of the mutated span; otherwise preserves/shifts user selection.
 */
export function adjustSelectionForRangeEdit(
  selStart: number,
  selEnd: number,
  rangeStart: number,
  rangeOldEnd: number,
  rangeNewEnd: number,
  maxLen: number,
): { start: number; end: number } {
  const delta = rangeNewEnd - rangeOldEnd;
  if (selStart === selEnd && selStart === rangeOldEnd) {
    const pos = Math.max(0, Math.min(rangeNewEnd, maxLen));
    return { start: pos, end: pos };
  }
  const mapOffset = (pos: number): number => {
    if (pos <= rangeStart) return pos;
    if (pos >= rangeOldEnd) return Math.max(rangeStart, pos + delta);
    return Math.min(pos, rangeNewEnd);
  };
  const nextStart = Math.max(0, Math.min(mapOffset(selStart), maxLen));
  const nextEnd = Math.max(nextStart, Math.min(mapOffset(selEnd), maxLen));
  return { start: nextStart, end: nextEnd };
}

export type SpanMutationResult = {
  value: string;
  caret: number;
  rangeStart: number;
  rangeOldEnd: number;
  rangeNewEnd: number;
  changed: boolean;
  span: LiveDictationSpan | null;
};

/** Apply a live streaming interim update into the textarea, creating, updating, or continuing past manual edits at the span end. */
export function applyLiveDictationInterim(
  value: string,
  span: LiveDictationSpan | null,
  interimText: string,
  selectionStart: number,
  selectionEnd: number,
): SpanMutationResult {
  const clean = interimText.trim();
  if (!span) {
    const s = Math.max(0, Math.min(selectionStart, value.length));
    const e = Math.max(s, Math.min(selectionEnd, value.length));
    if (!clean) {
      return { value, caret: s, rangeStart: s, rangeOldEnd: e, rangeNewEnd: e, changed: false, span: null };
    }
    const replaced = value.slice(s, e);
    const next = insertTranscript(value, clean, s, e);
    const insertedLen = next.value.length - (value.length - replaced.length);
    const end = s + insertedLen;
    return {
      value: next.value,
      caret: next.caret,
      rangeStart: s,
      rangeOldEnd: e,
      rangeNewEnd: end,
      changed: true,
      span: {
        start: s,
        end,
        inserted: next.value.slice(s, end),
        replaced,
        detached: false,
        afterContext: next.value.slice(end),
        lastRawText: clean,
        fullRawText: clean,
      },
    };
  }

  const cur = reconcileDictationSpan(value, span);
  if (cur.detached) {
    // User edited inside the live span: preserve their edit and append ONLY newly spoken trailing words at the span end.
    const base = cur.detachedBaseText ?? cur.fullRawText ?? cur.lastRawText ?? "";
    const suffix = extractDetachedSuffix(base, clean);
    if (!suffix) {
      return { value, caret: -1, rangeStart: 0, rangeOldEnd: 0, rangeNewEnd: 0, changed: false, span: cur };
    }
    const anchor = resolveDetachedAppendAnchor(value, cur);
    const next = insertTranscript(value, suffix, anchor, anchor);
    const insertedLen = next.value.length - value.length;
    const end = anchor + insertedLen;
    return {
      value: next.value,
      caret: next.caret,
      rangeStart: anchor,
      rangeOldEnd: anchor,
      rangeNewEnd: end,
      changed: true,
      span: {
        start: anchor,
        end,
        inserted: next.value.slice(anchor, end),
        replaced: "",
        detached: false,
        afterContext: next.value.slice(end),
        lastRawText: suffix,
        fullRawText: clean,
        detachedBaseText: base,
      },
    };
  }

  const effectiveText = cur.detachedBaseText ? extractDetachedSuffix(cur.detachedBaseText, clean) : clean;
  const before = value.slice(0, cur.start);
  const after = value.slice(cur.end);
  if (!effectiveText) {
    if (cur.detachedBaseText) {
      return { value, caret: -1, rangeStart: cur.start, rangeOldEnd: cur.end, rangeNewEnd: cur.end, changed: false, span: cur };
    }
    const restored = before + cur.replaced + after;
    const newEnd = cur.start + cur.replaced.length;
    return {
      value: restored,
      caret: newEnd,
      rangeStart: cur.start,
      rangeOldEnd: cur.end,
      rangeNewEnd: newEnd,
      changed: restored !== value,
      span: null,
    };
  }

  const next = insertTranscript(before + after, effectiveText, before.length, before.length);
  const insertedLen = next.value.length - (before.length + after.length);
  const end = before.length + insertedLen;
  return {
    value: next.value,
    caret: next.caret,
    rangeStart: cur.start,
    rangeOldEnd: cur.end,
    rangeNewEnd: end,
    changed: next.value !== value,
    span: {
      ...cur,
      start: before.length,
      end,
      inserted: next.value.slice(before.length, end),
      afterContext: next.value.slice(end),
      lastRawText: effectiveText,
      fullRawText: clean,
    },
  };
}

/** Finalize a live utterance span with its committed transcript (or insert at the selection when no interim span existed). */
export function commitLiveDictationSpan(
  value: string,
  span: LiveDictationSpan | null,
  finalText: string,
  selectionStart: number,
  selectionEnd: number,
): SpanMutationResult & { committedSpan: LiveDictationSpan | null } {
  const clean = finalText.trim();
  if (span) {
    const cur = reconcileDictationSpan(value, span);
    if (cur.detached) {
      const base = cur.detachedBaseText ?? cur.fullRawText ?? cur.lastRawText ?? "";
      const suffix = extractDetachedSuffix(base, clean);
      if (!suffix) {
        return {
          value,
          caret: -1,
          rangeStart: 0,
          rangeOldEnd: 0,
          rangeNewEnd: 0,
          changed: false,
          span: null,
          committedSpan: null,
        };
      }
      const anchor = resolveDetachedAppendAnchor(value, cur);
      const next = insertTranscript(value, suffix, anchor, anchor);
      const insertedLen = next.value.length - value.length;
      const end = anchor + insertedLen;
      return {
        value: next.value,
        caret: next.caret,
        rangeStart: anchor,
        rangeOldEnd: anchor,
        rangeNewEnd: end,
        changed: true,
        span: null,
        committedSpan: {
          start: anchor,
          end,
          inserted: next.value.slice(anchor, end),
          replaced: "",
          detached: false,
          afterContext: next.value.slice(end),
          lastRawText: suffix,
          fullRawText: clean,
        },
      };
    }

    const effectiveText = cur.detachedBaseText ? extractDetachedSuffix(cur.detachedBaseText, clean) : clean;
    const before = value.slice(0, cur.start);
    const after = value.slice(cur.end);
    if (!effectiveText) {
      if (cur.detachedBaseText) {
        return {
          value,
          caret: -1,
          rangeStart: cur.start,
          rangeOldEnd: cur.end,
          rangeNewEnd: cur.end,
          changed: false,
          span: null,
          committedSpan: cur,
        };
      }
      const restored = before + cur.replaced + after;
      const newEnd = cur.start + cur.replaced.length;
      return {
        value: restored,
        caret: newEnd,
        rangeStart: cur.start,
        rangeOldEnd: cur.end,
        rangeNewEnd: newEnd,
        changed: restored !== value,
        span: null,
        committedSpan: null,
      };
    }
    const next = insertTranscript(before + after, effectiveText, before.length, before.length);
    const insertedLen = next.value.length - (before.length + after.length);
    const end = before.length + insertedLen;
    return {
      value: next.value,
      caret: next.caret,
      rangeStart: cur.start,
      rangeOldEnd: cur.end,
      rangeNewEnd: end,
      changed: next.value !== value,
      span: null,
      committedSpan: {
        start: before.length,
        end,
        inserted: next.value.slice(before.length, end),
        replaced: cur.replaced,
        detached: false,
        afterContext: next.value.slice(end),
        lastRawText: effectiveText,
        fullRawText: clean,
      },
    };
  }

  if (!clean) {
    return {
      value,
      caret: -1,
      rangeStart: 0,
      rangeOldEnd: 0,
      rangeNewEnd: 0,
      changed: false,
      span: null,
      committedSpan: null,
    };
  }
  const s = Math.max(0, Math.min(selectionStart, value.length));
  const e = Math.max(s, Math.min(selectionEnd, value.length));
  const replaced = value.slice(s, e);
  const next = insertTranscript(value, clean, s, e);
  const insertedLen = next.value.length - (value.length - replaced.length);
  const end = s + insertedLen;
  return {
    value: next.value,
    caret: next.caret,
    rangeStart: s,
    rangeOldEnd: e,
    rangeNewEnd: end,
    changed: next.value !== value,
    span: null,
    committedSpan: {
      start: s,
      end,
      inserted: next.value.slice(s, end),
      replaced,
      detached: false,
      afterContext: next.value.slice(end),
      lastRawText: clean,
      fullRawText: clean,
    },
  };
}

/** Revert an attached live or committed utterance span back to the text it replaced (used on Cancel). */
export function revertLiveDictationSpan(
  value: string,
  span: LiveDictationSpan | null,
): { value: string; caret: number; span: null } {
  if (!span) return { value, caret: -1, span: null };
  const cur = reconcileDictationSpan(value, span);
  if (cur.detached) return { value, caret: -1, span: null };
  const before = value.slice(0, cur.start);
  const after = value.slice(cur.end);
  return {
    value: before + cur.replaced + after,
    caret: cur.start + cur.replaced.length,
    span: null,
  };
}

/** m:ss for the recording timer. */
export function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export type ComposerControl = "stop" | "mic" | "send" | "voice";
export type ComposerActionMode = { recording: boolean; controls: ComposerControl[]; canSend: boolean };

/**
 * Which composer controls show, left to right. The group is right-aligned, so
 * the primary circular button sits at the right edge with the mic just left of
 * it; Stop appears outside them on the left while a turn runs. When voice mode
 * is available, Voice and Send play pure double duty in that single primary
 * right-edge slot: empty box shows `voice` (even while running, since empty
 * nudges can't be sent), and typing or attaching content morphs it into `send`.
 * Dictating swaps the row for the waveform strip, which keeps Stop on its left
 * so a running turn can still be interrupted.
 */
export function composerActionMode(o: {
  dictating: boolean;
  running: boolean;
  hasContent: boolean;
  dictationAvailable: boolean;
  voiceAvailable?: boolean;
}): ComposerActionMode {
  const controls: ComposerControl[] = [];
  const voice = !!o.voiceAvailable;
  const showVoice = voice && !o.hasContent;
  if (o.running) controls.push("stop");
  if (o.dictationAvailable) controls.push("mic");
  if (showVoice) {
    controls.push("voice");
  } else if (o.dictationAvailable || voice || !o.running || o.hasContent) {
    controls.push("send");
  }
  return { recording: o.dictating, controls, canSend: o.hasContent };
}
