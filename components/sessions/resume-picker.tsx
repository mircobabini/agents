"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Icons } from "../nav/icons";

type Saved = {
  id: string;
  harness: string;
  kind: string;
  path: string;
  title: string | null;
  last_activity_at: string;
  bytes: number;
  thread_id: string | null;
  live: boolean;
  live_in: "chat" | "terminal" | null;
};

export type ResumeResult =
  | { action: "open" | "resume" | "switched"; threadId: string }
  | { action: "started"; threadId: string; harness: string };

function ago(iso: string): string {
  const min = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(min) || min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * The browser's /resume: saved Claude Code, Codex, and pi sessions from the
 * workspace's folder. Picking one opens the chat that already has it, reopens
 * that chat's ended session, or starts it (in `threadId` when given).
 */
export function ResumePicker({ workspaceId, harness, harnessLabels, fromThreadId, threadId, isAdmin = false, onClose, onDone }: {
  workspaceId: string;
  /** Admins can take over a session running in a terminal's pane; members can't. */
  isAdmin?: boolean;
  /** Only this harness's sessions; null lists every harness the workspace runs. */
  harness: string | null;
  harnessLabels: Record<string, string>;
  /** The live session chat the picker was opened from. */
  fromThreadId?: string | null;
  /** An empty chat to start the picked session in. */
  threadId?: string | null;
  onClose: () => void;
  onDone: (result: ResumeResult) => void;
}) {
  const [sessions, setSessions] = useState<Saved[] | null>(null);
  // Open in someone else's chat, or (for a member) running in a terminal: opening it would be refused.
  const isBlocked = (s: Saved) => (s.live_in === "chat" && !s.thread_id) || (s.live_in === "terminal" && !isAdmin);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    let cancelled = false;
    const qs = new URLSearchParams({ workspaceId, limit: "50" });
    if (harness) qs.set("harness", harness);
    fetch(`/api/sessions/saved?${qs}`)
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
        if (!cancelled) setSessions(body.sessions ?? []);
      })
      .catch((err) => { if (!cancelled) { setError((err as Error).message || "Couldn't list saved sessions"); setSessions([]); } });
    return () => { cancelled = true; };
  }, [workspaceId, harness]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (sessions ?? []).filter((s) => !q || (s.title ?? "").toLowerCase().includes(q) || s.id.toLowerCase().includes(q));
  }, [sessions, query]);
  useEffect(() => { setCursor(0); }, [query]);
  useEffect(() => { listRef.current?.querySelector<HTMLElement>(`[data-index="${cursor}"]`)?.scrollIntoView({ block: "nearest" }); }, [cursor]);

  async function pick(s: Saved) {
    if (busy || isBlocked(s)) return;
    setBusy(s.id);
    setError(null);
    try {
      const res = await fetch("/api/sessions/saved", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId, harness: s.harness, id: s.id, path: s.path, fromThreadId: fromThreadId ?? null, threadId: threadId ?? null, clientId: `saved-${Date.now()}` }),
      });
      const result = await res.json().catch(() => ({}));
      // Already running in another chat of the caller's: go there.
      if (!res.ok && result.code === "session_open_elsewhere" && result.thread_id) { onDone({ action: "open", threadId: result.thread_id }); return; }
      if (!res.ok) throw new Error(result.error || `HTTP ${res.status}`);
      if (result.action === "resume") {
        const r = await fetch(`/api/sessions/${result.threadId}/resume`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId: `resume-${Date.now()}` }),
        });
        const body = await r.json().catch(() => ({}));
        // Reopened meanwhile (another tab): it's running, so going there is what was wanted.
        if (!r.ok && body.code === "session_open_elsewhere" && body.thread_id) { onDone({ action: "open", threadId: body.thread_id }); return; }
        if (!r.ok && body.code !== "session_open") throw new Error(body.error || `HTTP ${r.status}`);
      }
      onDone(result as ResumeResult);
    } catch (err) {
      setError((err as Error).message || "Couldn't open the session");
      setBusy(null);
    }
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === "Escape" && !busy) { e.preventDefault(); onClose(); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => Math.min(shown.length - 1, c + 1)); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); return; }
    if (e.key === "Enter" && shown[cursor]) { e.preventDefault(); void pick(shown[cursor]); }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center p-4 pt-[10vh]" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }} style={{ background: "rgba(0,0,0,0.45)" }}>
      <div
        aria-labelledby="resume-picker-title"
        aria-modal="true"
        className="flex max-h-[75vh] w-full max-w-xl flex-col rounded-xl border shadow-xl"
        onKeyDown={onKey}
        role="dialog"
        style={{ background: "var(--fg-panel)", borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
      >
        <div className="flex items-center justify-between gap-2 px-4 pt-4">
          <h2 className="text-base font-semibold" id="resume-picker-title">Resume a session</h2>
          <button aria-label="Close" className="rounded p-1 transition hover:opacity-70 [&>svg]:h-4 [&>svg]:w-4" disabled={!!busy} onClick={onClose} style={{ color: "var(--fg-text-muted)" }} type="button">{Icons.close}</button>
        </div>
        <div className="px-4 pb-2 pt-3">
          <input
            aria-label="Filter sessions"
            autoFocus
            className="w-full rounded-lg border px-3 py-1.5 text-sm outline-none"
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by first prompt…"
            style={{ background: "var(--fg-input-bg)", borderColor: "var(--fg-elevated-border)", color: "var(--fg-input-text)" }}
            value={query}
          />
        </div>
        {error && <div className="px-4 pb-2 text-xs" style={{ color: "var(--fg-error-text)" }}>{error}</div>}
        <ul ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" role="listbox" aria-label="Saved sessions">
          {sessions === null && <li className="px-2 py-6 text-center text-sm" style={{ color: "var(--fg-text-dim)" }}>Loading saved sessions…</li>}
          {sessions !== null && shown.length === 0 && !error && (
            <li className="px-2 py-6 text-center text-sm" style={{ color: "var(--fg-text-dim)" }}>{query ? "No sessions match." : "No saved sessions in this workspace's folder yet."}</li>
          )}
          {shown.map((s, i) => {
            const blocked = isBlocked(s);
            const status = s.live ? (s.thread_id ? "Open in a chat" : s.live_in === "terminal" ? (isAdmin ? "Running in a terminal: opening takes over its pane" : "Running in a terminal") : "Open in another chat") : s.thread_id ? "Ended chat" : null;
            return (
              <li key={`${s.harness}:${s.id}`} aria-selected={i === cursor} data-index={i} role="option">
                <button
                  className="flex w-full items-start gap-3 rounded-lg px-3 py-2 text-left transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={blocked || (!!busy && busy !== s.id)}
                  onClick={() => void pick(s)}
                  onMouseEnter={() => setCursor(i)}
                  style={{ background: i === cursor ? "var(--fg-accent-subtle-bg)" : "transparent" }}
                  title={blocked ? "Already running elsewhere: a second process on the same session would corrupt it" : undefined}
                  type="button"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm" style={{ color: s.title ? "var(--fg-text)" : "var(--fg-text-muted)" }}>{busy === s.id ? "Opening…" : s.title ?? "(first prompt not found)"}</span>
                    <span className="block truncate text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
                      {[harnessLabels[s.harness] ?? s.harness, ago(s.last_activity_at), size(s.bytes)].join(" · ")}
                    </span>
                  </span>
                  {status && (
                    <span className="mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[10px]" style={{ background: "var(--fg-elevated)", color: s.live ? "var(--fg-accent)" : "var(--fg-text-muted)" }}>{status}</span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
