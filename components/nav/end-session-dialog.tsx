"use client";

import { useEffect, useRef, useState } from "react";
import { closeNeedsConfirm, type CloseCheck as Check } from "@/lib/sessions/close-check";
import { HARNESS_NAMES } from "./agent-avatar";

type Target = { id: string; title: string; harness: string | null };

/**
 * Archiving a chat with a live harness session ends the session too. Idle
 * sessions close without asking; a running turn, an open question, or shells
 * still going (background Bash commands) get a warning first.
 */
export function EndSessionDialog({ target, onArchive, onClose }: {
  target: Target;
  onArchive: (threadId: string) => void;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<"checking" | "confirm" | "ending" | "error">("checking");
  const [check, setCheck] = useState<Check | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Once the dialog has been shown, it stays up through "Ending…" instead of collapsing to the status pill.
  const [asked, setAsked] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const harness = target.harness ? HARNESS_NAMES[target.harness] ?? target.harness : "The session";

  // `recheck`: the server checks again and refuses (409) if the session got busy since.
  const end = async (recheck = false) => {
    setPhase("ending");
    try {
      const res = await fetch(`/api/sessions/${target.id}${recheck ? "?check=1" : ""}`, { method: "DELETE" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (res.status === 409 && body?.code === "session_busy") {
          setCheck(body.check ?? null);
          setAsked(true);
          setPhase("confirm");
          return;
        }
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
      onArchive(target.id);
      onClose();
    } catch (err) {
      setError((err as Error).message || "Couldn't end the session");
      setPhase("error");
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let result: Check | null = null;
      try {
        const res = await fetch(`/api/sessions/${target.id}/close-check`);
        if (res.ok) result = await res.json();
        // 410: the pane is already gone, so there's nothing to end.
        else if (res.status === 410) result = { open: false, status: null, shells: [] };
      } catch { /* unknown: ask */ }
      if (cancelled) return;
      // Already gone: nothing to end.
      if (result && !result.open) { onArchive(target.id); onClose(); return; }
      if (!closeNeedsConfirm(result)) { void end(true); return; }
      setCheck(result);
      setAsked(true);
      setPhase("confirm");
    })();
    return () => { cancelled = true; };
  }, [target.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (phase === "confirm" || phase === "error") cancelRef.current?.focus(); }, [phase]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && phase !== "ending") { e.preventDefault(); onClose(); } };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [phase, onClose]);

  // Idle sessions close without a dialog; only a short status shows while that happens.
  if (phase === "checking" || (phase === "ending" && !asked)) {
    return (
      <div aria-live="polite" className="fixed bottom-4 left-1/2 z-[60] -translate-x-1/2 rounded-lg px-3 py-2 text-xs shadow-lg" role="status" style={{ background: "var(--fg-text)", color: "var(--fg-page-bg)" }}>
        {phase === "checking" ? "Checking the session…" : "Ending the session…"}
      </div>
    );
  }

  const reasons: string[] = [];
  if (!check) reasons.push("Couldn't check whether it's still working.");
  else {
    if (check.status === "working") reasons.push(`${harness} is still working on a turn.`);
    else if (check.status === "blocked") reasons.push(`${harness} is waiting on an answer from you.`);
    else if (check.status !== "idle" && check.status !== "done") reasons.push(`Couldn't tell whether ${harness} is still working.`);
    if (check.shells === null) reasons.push("Couldn't check for shell commands still running.");
    else if (check.shells.length) reasons.push(`${check.shells.length} shell command${check.shells.length === 1 ? " is" : "s are"} still running:`);
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,0.45)" }} onMouseDown={(e) => { if (e.target === e.currentTarget && phase !== "ending") onClose(); }}>
      <div
        aria-describedby="end-session-body"
        aria-labelledby="end-session-title"
        aria-modal="true"
        className="w-full max-w-lg rounded-xl border p-5 shadow-xl"
        role="alertdialog"
        style={{ background: "var(--fg-panel)", borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
      >
        <h2 className="text-base font-semibold" id="end-session-title">
          {phase === "error" ? "Couldn't end the session" : "End this session and archive?"}
        </h2>
        <div className="mt-2 space-y-2 text-sm" id="end-session-body" style={{ color: "var(--fg-text-muted)" }}>
          <p className="break-words" style={{ color: "var(--fg-text)" }}>{target.title}</p>
          {phase === "error" ? (
            <p>{error} The chat wasn&apos;t archived.</p>
          ) : (
            <>
              {reasons.map((r) => <p key={r}>{r}</p>)}
              {!!check?.shells?.length && (
                <ul className="max-h-48 space-y-2 overflow-y-auto rounded-md border p-2 font-mono text-[11px] leading-relaxed" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text)" }}>
                  {check.shells.map((s) => <li key={s.pid} className="whitespace-pre-wrap break-all">{s.command || `pid ${s.pid}`}</li>)}
                </ul>
              )}
              <p>Ending it stops the terminal and everything running in it. The transcript stays in the chat.</p>
            </>
          )}
        </div>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            ref={cancelRef}
            className="rounded-lg border px-3 py-1.5 text-sm transition hover:opacity-80"
            disabled={phase === "ending"}
            onClick={onClose}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
            type="button"
          >
            Cancel
          </button>
          {phase === "error" && (
            <button
              className="rounded-lg border px-3 py-1.5 text-sm transition hover:opacity-80"
              onClick={() => { onArchive(target.id); onClose(); }}
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
              type="button"
            >
              Archive, keep it running
            </button>
          )}
          <button
            className="rounded-lg px-3 py-1.5 text-sm font-medium transition hover:opacity-90"
            disabled={phase === "ending"}
            onClick={() => void end(false)}
            style={{ background: "var(--fg-error-text)", color: "var(--fg-panel)" }}
            type="button"
          >
            {phase === "ending" ? "Ending…" : phase === "error" ? "Try again" : "End session & archive"}
          </button>
        </div>
      </div>
    </div>
  );
}
