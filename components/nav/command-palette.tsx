"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icons } from "./icons";

export type Command = {
  id: string;
  label: string;
  group: "Go to" | "Actions" | "Chats";
  icon?: ReactNode;
  hint?: string;
  run: () => void;
};

const MAX_CHATS = 8;

function Modal({ onClose, label, children, width = "max-w-lg" }: { onClose: () => void; label: string; children: ReactNode; width?: string }) {
  return (
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center bg-black/40 px-4 pt-[12vh]"
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div aria-label={label} aria-modal="true" className={`w-full ${width} overflow-hidden rounded-xl border shadow-2xl`} role="dialog" style={{ background: "var(--fg-panel)", borderColor: "var(--fg-elevated-border)" }}>
        {children}
      </div>
    </div>
  );
}

/** ⌘K: jump to a destination, run an action, or open a chat by title. */
export function CommandPalette({ commands, chats, onClose }: { commands: Command[]; chats: Command[]; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (c: Command) => !q || c.label.toLowerCase().includes(q);
    const chatHits = chats.filter(match).slice(0, q ? MAX_CHATS : 5);
    return [...commands.filter(match), ...chatHits];
  }, [commands, chats, query]);

  useEffect(() => { listRef.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" }); }, [index]);

  function runAt(i: number) {
    const cmd = results[i];
    if (!cmd) return;
    onClose();
    cmd.run();
  }

  let lastGroup = "";
  return (
    <Modal label="Command palette" onClose={onClose}>
      <div className="flex items-center gap-2 border-b px-3" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <span aria-hidden style={{ color: "var(--fg-text-dim)" }}>{Icons.search}</span>
        <input
          aria-activedescendant={results[index] ? `cmd-${results[index].id}` : undefined}
          aria-controls="command-results"
          aria-label="Search commands and chats"
          autoFocus
          className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none"
          onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(results.length - 1, i + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(0, i - 1)); }
            else if (e.key === "Enter") { e.preventDefault(); runAt(index); }
            else if (e.key === "Escape") { e.preventDefault(); onClose(); }
          }}
          placeholder="Go to, run, or find a chat…"
          role="combobox"
          aria-expanded="true"
          style={{ color: "var(--fg-text)" }}
          value={query}
        />
        <kbd className="rounded border px-1.5 text-[10px]" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}>esc</kbd>
      </div>
      <div ref={listRef} className="max-h-[50vh] overflow-y-auto py-1" id="command-results" role="listbox">
        {results.length === 0 && <div className="px-4 py-6 text-center text-sm" style={{ color: "var(--fg-text-dim)" }}>No matches</div>}
        {results.map((cmd, i) => {
          const header = cmd.group !== lastGroup ? cmd.group : null;
          lastGroup = cmd.group;
          return (
            <div key={`${cmd.group}-${cmd.id}`}>
              {header && <div className="px-4 pb-1 pt-2 text-[10px] uppercase tracking-[0.18em]" style={{ color: "var(--fg-text-dim)" }}>{header}</div>}
              <button
                aria-selected={i === index}
                className="flex w-full items-center gap-3 px-4 py-2 text-left text-[13px]"
                data-index={i}
                id={`cmd-${cmd.id}`}
                onClick={() => runAt(i)}
                onMouseMove={() => setIndex(i)}
                role="option"
                style={{ background: i === index ? "var(--fg-accent-subtle-bg)" : undefined, color: "var(--fg-text)" }}
                type="button"
              >
                <span className="flex w-4 shrink-0 justify-center" style={{ color: "var(--fg-text-muted)" }}>{cmd.icon ?? Icons.chats}</span>
                <span className="min-w-0 flex-1 truncate">{cmd.label}</span>
                {cmd.hint && <span className="shrink-0 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>{cmd.hint}</span>}
              </button>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

const SHORTCUTS: Array<[string, string]> = [
  ["⌘K / Ctrl K", "Command palette"],
  ["/", "Search chats"],
  ["j / k", "Next / previous chat"],
  ["Enter", "Open the highlighted chat"],
  ["e", "Archive the highlighted chat"],
  ["s", "Star or unstar the highlighted chat"],
  ["u", "Mark the highlighted chat unread"],
  ["[", "Show or hide the inbox"],
  ["Esc", "Stop a running response"],
  ["?", "This list"],
];

export function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" || e.key === "?") { e.preventDefault(); onClose(); } };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <Modal label="Keyboard shortcuts" onClose={onClose} width="max-w-sm">
      <div className="flex items-center justify-between border-b px-4 py-3" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <h2 className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>Keyboard shortcuts</h2>
        <button aria-label="Close" className="rounded p-1 transition hover:opacity-70" onClick={onClose} style={{ color: "var(--fg-text-muted)" }} type="button">{Icons.close}</button>
      </div>
      <dl className="px-4 py-3 text-[13px]">
        {SHORTCUTS.map(([keys, label]) => (
          <div key={keys} className="flex items-center justify-between gap-4 py-1.5">
            <dt style={{ color: "var(--fg-text-muted)" }}>{label}</dt>
            <dd><kbd className="rounded border px-1.5 py-0.5 text-[11px]" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}>{keys}</kbd></dd>
          </div>
        ))}
      </dl>
      <p className="border-t px-4 py-2.5 text-[11px]" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}>Shortcuts are shortcuts only. Everything here is also a button.</p>
    </Modal>
  );
}
