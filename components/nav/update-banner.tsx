"use client";

import { Icons } from "./icons";

/** Compact floating pill offering a one-tap reload when a newer build is live. */
export function UpdateBanner({ onReload, onDismiss }: { onReload: () => void; onDismiss: () => void }) {
  return (
    <div
      aria-live="polite"
      className="fixed left-1/2 top-[64px] z-[55] flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 items-center gap-2 rounded-full border py-1 pl-3 pr-1.5 shadow-lg md:top-[52px]"
      role="status"
      style={{ background: "var(--fg-panel)", borderColor: "var(--fg-accent)", color: "var(--fg-text)" }}
    >
      <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--fg-accent)" }} />
      <span className="truncate text-xs font-medium">Update available</span>
      <button
        className="flex min-h-9 shrink-0 items-center rounded-full px-3.5 text-xs font-medium transition hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fg-accent)] md:min-h-7 md:px-3"
        onClick={onReload}
        style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
        type="button"
      >
        Reload
      </button>
      <button
        aria-label="Dismiss update notice"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition hover:opacity-70 focus-visible:outline-2 focus-visible:outline-[var(--fg-accent)] md:h-7 md:w-7"
        onClick={onDismiss}
        style={{ color: "var(--fg-text-muted)" }}
        type="button"
      >
        {Icons.close}
      </button>
    </div>
  );
}
