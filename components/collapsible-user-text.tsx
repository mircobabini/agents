"use client";

import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { USER_MESSAGE_PREVIEW_LINES, isLongUserMessage, setUserMessageExpanded, takeUserMessageExpanded } from "@/lib/user-message-collapse";

// Eased fade over the last line and a half of a collapsed preview.
const FADE = `linear-gradient(to bottom, #000 calc(100% - 1.5lh), rgb(0 0 0 / .62) calc(100% - 1lh), rgb(0 0 0 / .26) calc(100% - .5lh), rgb(0 0 0 / .06) calc(100% - .15lh), rgb(0 0 0 / 0) 100%)`;
const COLLAPSED: CSSProperties = {
  maxHeight: `${USER_MESSAGE_PREVIEW_LINES}lh`,
  overflow: "hidden",
};
const FADED: CSSProperties = { ...COLLAPSED, maskImage: FADE, WebkitMaskImage: FADE };

/**
 * A user message with its line breaks kept. Long ones show the first few lines and a
 * "Show more" / "Show less" toggle; `id` keeps the reader's choice across refreshes.
 * A pending bubble records its choice under `sendKey`; the transcript turn that replaces it
 * takes it once through `receiveKey`.
 */
export function CollapsibleUserText({ id, sendKey, receiveKey, text, className, style }: { id?: string | null; sendKey?: string | null; receiveKey?: string | null; text: string; className?: string; style?: CSSProperties }) {
  const long = isLongUserMessage(text);
  const [expanded, setExpanded] = useState(() => takeUserMessageExpanded(id, receiveKey));
  const [overflows, setOverflows] = useState(long);
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!long || expanded || !el) return;
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    check();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [long, expanded, text]);

  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    setUserMessageExpanded(id, next);
    setUserMessageExpanded(sendKey, next);
  };
  const clipped = long && !expanded;
  const showToggle = long && (expanded || overflows);

  return (
    <div className={className} style={style}>
      <div ref={ref} className="whitespace-pre-wrap break-words" style={clipped ? (overflows ? FADED : COLLAPSED) : undefined}>
        {text}
      </div>
      {showToggle && (
        <button
          aria-expanded={expanded}
          className="mt-1 inline-flex items-center gap-1 rounded text-[0.875em] transition hover:opacity-75 focus-visible:outline-2 focus-visible:outline-[var(--fg-accent)]"
          onClick={toggle}
          style={{ color: "var(--fg-text-muted)" }}
          type="button"
        >
          {expanded ? "Show less" : "Show more"}
          <svg aria-hidden className={`h-3 w-3 transition-transform ${expanded ? "rotate-180" : ""}`} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} viewBox="0 0 24 24">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      )}
    </div>
  );
}
