"use client";

export type HarnessDef = { id: string; label: string; kind: string | null; default?: string; models: Array<{ id: string; label: string }> };
export type RunChoice = { harness: string; model: string | null };

/**
 * Above a new chat's composer when the workspace runs a harness: what the
 * first message will start, and where. Start errors show here too.
 */
export function RunInfoBar({ label, folder, error, onResume }: {
  /** "Claude Code · Opus 5.5", or null when the chat runs with Chat. */
  label: string | null;
  folder: string | null;
  error: string | null;
  /** Offered when the harness can reopen a saved session. */
  onResume?: () => void;
}) {
  return (
    <div className="mx-auto mb-1 w-full max-w-3xl px-2 text-xs md:px-4">
      {label && (
        <div className="flex items-center gap-2" style={{ color: "var(--fg-text-muted)" }}>
          <span className="min-w-0 truncate">
            Your first message starts <span style={{ color: "var(--fg-text)" }}>{label}</span>
            {folder && <> in <span className="font-mono text-[11px]">{folder}</span></>}
          </span>
          {onResume && (
            <button className="ml-auto shrink-0 underline-offset-2 transition hover:underline" onClick={onResume} style={{ color: "var(--fg-accent)" }} title="Pick a saved session to resume (or type /resume)" type="button">Resume…</button>
          )}
        </div>
      )}
      {error && <div className="mt-1" style={{ color: "var(--fg-error-text)" }}>{error}</div>}
    </div>
  );
}
