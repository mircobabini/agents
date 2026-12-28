"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Icons } from "./nav/icons";

type ChangeStatus = "added" | "modified" | "deleted" | "renamed";
type Change = { path: string; status: ChangeStatus; from?: string };
type Changes = { mode: "git" | "chat"; files: Change[]; truncated: boolean };

const STATUS: Record<ChangeStatus, { letter: string; label: string }> = {
  added: { letter: "A", label: "Added" },
  modified: { letter: "M", label: "Modified" },
  deleted: { letter: "D", label: "Deleted" },
  renamed: { letter: "R", label: "Renamed" },
};

/**
 * The workspace pane's default view: files that changed. A git repo shows its
 * uncommitted changes; any other workspace shows what this chat wrote.
 */
export function WorkspaceChanges({ threadId, refreshNonce, visible = true, onOpen, projects = [], onShowProjects }: {
  threadId: string;
  /** Bump after agent file writes to refetch. */
  refreshNonce: number;
  /** Pause fetching and polling while the Changed pane is closed or collapsed. */
  visible?: boolean;
  onOpen: (path: string) => void;
  /** Project folders this chat is working in (lib/project-folders); shown with a link to them in Files. */
  projects?: string[];
  onShowProjects?: () => void;
}) {
  const [changes, setChanges] = useState<Changes | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Only the newest request may update state, and a refetch waits for one in flight.
  const requestSeq = useRef(0);
  const inFlight = useRef(false);
  const load = useCallback((quiet = false) => {
    if (!visible || inFlight.current) return;
    inFlight.current = true;
    const seq = ++requestSeq.current;
    if (!quiet) setLoading(true);
    fetch(`/api/threads/${encodeURIComponent(threadId)}/workspace-changes`)
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || "Couldn't list changes");
        if (seq === requestSeq.current) { setChanges(data as Changes); setError(null); }
      })
      .catch((err: Error) => { if (seq === requestSeq.current) setError(err.message); })
      .finally(() => { inFlight.current = false; if (seq === requestSeq.current) setLoading(false); });
  }, [threadId, visible]);

  useEffect(() => {
    if (!visible) return;
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load, refreshNonce, visible]);

  // Edits made outside this chat (an editor, a terminal session) show up on return to the tab.
  useEffect(() => {
    if (!visible) return;
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load, visible]);

  // While the list is on screen, recheck quietly every few seconds (git status is cheap).
  useEffect(() => {
    if (!visible) return;
    const iv = setInterval(() => { if (document.visibilityState === "visible") load(true); }, 5000);
    return () => clearInterval(iv);
  }, [load, visible]);

  const heading = changes?.mode === "git" ? "Uncommitted changes" : "Changed in this chat";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3">
        <span className="text-[10px] uppercase tracking-[0.18em]" style={{ color: "var(--fg-text-dim)" }}>{heading}</span>
        {changes && <span className="text-[10px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>{changes.files.length}{changes.truncated ? "+" : ""}</span>}
        <button
          aria-label="Refresh changes"
          className={`ml-auto rounded p-1 transition hover:opacity-70 ${loading ? "animate-spin" : ""}`}
          onClick={() => load()}
          style={{ color: "var(--fg-text-muted)" }}
          title="Refresh"
          type="button"
        >
          {Icons.retry}
        </button>
      </div>
      {projects.length > 0 && onShowProjects && (
        <div className="mx-2 mb-2 flex shrink-0 items-center gap-2 rounded-md border px-2.5 py-1.5 text-[11px]" style={{ borderColor: "var(--fg-accent-subtle-border)", background: "var(--fg-accent-subtle-bg)", color: "var(--fg-accent-subtle-text)" }}>
          <span className="min-w-0 flex-1 truncate" title={projects.join(", ")}>Working in <span className="font-mono" style={{ color: "var(--fg-text)" }}>{projects[0]}</span>{projects.length > 1 ? ` +${projects.length - 1}` : ""}</span>
          <button className="shrink-0 font-medium underline-offset-2 hover:underline" onClick={onShowProjects} style={{ color: "var(--fg-text)" }} type="button">Show in Files</button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" role="list">
        {error && <div className="px-2 py-3 text-xs" style={{ color: "var(--fg-error-text)" }}>{error}</div>}
        {!error && changes && changes.files.length === 0 && (
          <div className="px-4 py-10 text-center">
            <div className="text-sm" style={{ color: "var(--fg-text)" }}>No changes yet</div>
            <div className="mt-1 text-xs" style={{ color: "var(--fg-text-dim)" }}>
              {changes.mode === "git" ? "The working tree matches the last commit." : "Files this chat creates or edits will show here."}
            </div>
          </div>
        )}
        {changes?.files.map((f) => {
          const slash = f.path.lastIndexOf("/");
          const dir = slash >= 0 ? f.path.slice(0, slash + 1) : "";
          const name = f.path.slice(slash + 1);
          const deleted = f.status === "deleted";
          const s = STATUS[f.status];
          return (
            <div key={`${f.status}:${f.path}`} role="listitem">
              <button
                className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition hover:bg-[var(--fg-accent-subtle-bg)] disabled:cursor-default disabled:hover:bg-transparent"
                disabled={deleted}
                onClick={() => onOpen(f.path)}
                title={f.from ? `${s.label} from ${f.from}` : `${s.label}: ${f.path}`}
                type="button"
              >
                <span
                  aria-label={s.label}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-semibold"
                  style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
                >
                  {s.letter}
                </span>
                <span className={`min-w-0 flex-1 truncate text-[13px] ${deleted ? "line-through" : ""}`} style={{ color: deleted ? "var(--fg-text-dim)" : "var(--fg-text)" }}>
                  {name}
                  {dir && <span className="ml-1.5 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>{dir}</span>}
                </span>
              </button>
            </div>
          );
        })}
        {changes?.truncated && <div className="px-2 py-2 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>Showing the first 500.</div>}
      </div>
    </div>
  );
}
