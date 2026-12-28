"use client";

import { useEffect, useState } from "react";
import { MarkdownContent } from "../markdown-content";
import type { DialogChoice } from "@/lib/sessions/dialog";

// How long a tap shows as sending before we give up waiting for the dialog to change.
const PENDING_MS = 12000;

export type QuestionCardAction =
  | { action: "pick"; index: number }
  | { action: "custom"; text: string }
  | { action: "step"; index: number }
  | { action: "advance" | "back" | "submit_review" | "cancel" | "chat" };

type Pending = number | "custom" | "submit" | "tab" | "nav" | "chat";

/**
 * Natural inline chat card for a blocked harness session (Claude Code, Codex,
 * Antigravity, pi): clickable question tabs, radio/checkbox options, inline
 * custom answer input, review summary, and permission prompts.
 */
export function QuestionCard({
  dialog,
  choice,
  harness,
  onAction,
  focusComposer,
  openTerminal,
  refresh,
}: {
  dialog: string | null;
  choice: DialogChoice | null;
  harness: string;
  onAction: (payload: QuestionCardAction) => Promise<boolean>;
  focusComposer: () => void;
  openTerminal?: () => void;
  refresh: () => void;
}) {
  const [pending, setPending] = useState<{ sig: string | null; question: string | null; step: number | null; what: Pending } | null>(null);
  const [flipped, setFlipped] = useState<{ sig: string | null; on: Record<number, boolean> }>({ sig: null, on: {} });

  // Track the inline custom-answer draft per (question, activeStep) so switching tabs resets cleanly
  // while showing any existing custom text already in the terminal's free-text row.
  const questionKey = `${choice?.activeStep ?? "x"}::${choice?.question ?? ""}::${choice?.freeTextValue ?? ""}`;
  const [customState, setCustomState] = useState<{ key: string; value: string }>({
    key: questionKey,
    value: choice?.freeTextValue ?? "",
  });
  const customDraft = customState.key === questionKey ? customState.value : (choice?.freeTextValue ?? "");
  const setCustomDraft = (value: string) => setCustomState({ key: questionKey, value });

  const question = choice?.question ?? null;
  const activeStep = choice?.activeStep ?? null;
  // A tap stays pending until the question, step, or screen changes.
  const active = !pending
    ? null
    : pending.what === "nav" || pending.what === "tab" || pending.what === "chat"
      ? (pending.sig === dialog && pending.step === activeStep ? pending.what : null)
      : pending.question === question && pending.step === activeStep
        ? pending.what
        : null;
  const flips = flipped.sig === dialog ? flipped.on : {};

  useEffect(() => {
    if (!pending) return;
    const t = setTimeout(() => setPending(null), PENDING_MS);
    return () => clearTimeout(t);
  }, [pending]);

  async function run(what: Pending, payload: QuestionCardAction, after?: () => void) {
    if (active != null) return;
    setPending({ sig: dialog, question, step: activeStep, what });
    const ok = await onAction(payload);
    if (!ok) {
      setPending(null);
      return;
    }
    after?.();
    for (const ms of [150, 500, 1100, 2000]) setTimeout(refresh, ms);
  }

  function pick(i: number) {
    if (!choice || active != null) return;
    if (choice.multi && choice.checked[i] != null) {
      setFlipped((prev) => ({
        sig: dialog,
        on: { ...(prev.sig === dialog ? prev.on : {}), [i]: !((prev.sig === dialog ? prev.on[i] : undefined) ?? choice.checked[i]) },
      }));
      void onAction({ action: "pick", index: i }).then((ok) => {
        if (ok) {
          for (const ms of [200, 700]) setTimeout(refresh, ms);
        } else {
          setFlipped((prev) => {
            if (prev.sig !== dialog) return prev;
            const next = { ...prev.on };
            delete next[i];
            return { sig: dialog, on: next };
          });
        }
      });
      return;
    }
    void run(i, { action: "pick", index: i });
  }

  function submitCustom() {
    const trimmed = customDraft.trim();
    if (!trimmed || active != null) return;
    void run("custom", { action: "custom", text: trimmed }, () => {
      if (choice?.multi) {
        // Multi-select keeps us on the same question with the custom box checked; clear spinner once screen updates.
        setPending(null);
      }
    });
  }

  const permission = choice?.kind === "permission";
  const tone = permission
    ? { bg: "var(--fg-error-bg)", border: "var(--fg-error-border)", label: "var(--fg-error-text)" }
    : { bg: "var(--fg-assistant-bg)", border: "var(--fg-assistant-border)", label: "var(--fg-accent-subtle-text)" };
  const eyebrow = permission ? "Needs permission" : choice?.kind === "question" ? `${harness} is asking` : "Waiting on you";
  const review = !!choice?.review;
  const steps = choice?.steps ?? [];
  const showTabs = steps.length > 1 || (steps.length >= 1 && !!choice?.hasSubmitTab);
  const rows = choice && !review
    ? choice.options.map((_, i) => i).filter((i) => i !== choice.freeText && i !== choice.chat)
    : [];
  const submitAt = choice ? choice.options.findIndex((o) => /^submit answers$/i.test(o)) : -1;
  const cancelAt = submitAt >= 0 ? choice!.options.findIndex((o) => /^cancel$/i.test(o)) : -1;
  const isLastStep = activeStep != null && steps.length > 0 ? activeStep >= steps.length - 1 : true;
  const navBlockedByModalText =
    !!choice?.editingFreeText &&
    choice.freeTextMode !== "claude_inline" &&
    !!choice.freeTextValue &&
    (choice.freeTextMode === "agy_write_in" || isLastStep);
  const canGoBack = !navBlockedByModalText && (review || (activeStep != null ? activeStep > 0 : steps.length > 1));
  const canJumpTabs = activeStep != null && !navBlockedByModalText;
  const busy = active != null;
  const customChecked = choice?.freeText != null && choice.multi ? (flips[choice.freeText] ?? choice.checked[choice.freeText] ?? false) : false;
  const customAnswered = choice?.freeText != null && !choice.multi && choice.answeredOption === choice.freeText;
  const advanceLabel = choice?.submitLabel === "Submit" || (isLastStep && choice?.hasSubmitTab)
    ? "Review & submit"
    : isLastStep && choice?.multiToggleKey === "Space"
      ? "Submit answers"
      : "Next";

  return (
    <div aria-live={permission ? "assertive" : "polite"} role={permission ? "alert" : undefined}>
      <div
        className="rounded-2xl border px-4 py-3"
        style={{ background: tone.bg, borderColor: tone.border, color: "var(--fg-text)", fontSize: "var(--fg-chat-font-size)" }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em]" style={{ color: tone.label }}>
            <span aria-hidden>{permission ? "▲" : "●"}</span>
            <span>{eyebrow}</span>
            {!showTabs && choice?.header && (
              <span className="truncate font-normal normal-case tracking-normal" style={{ color: "var(--fg-text-muted)" }}>· {choice.header}</span>
            )}
          </div>
          {steps.length > 1 && (
            <span className="shrink-0 text-[11px] font-medium tabular-nums" style={{ color: "var(--fg-text-muted)" }}>
              {review ? "Review" : activeStep != null ? `${Math.min(activeStep + 1, steps.length)} / ${steps.length}` : `${steps.length} questions`}
            </span>
          )}
        </div>

        {/* Clickable multi-question tab bar */}
        {showTabs && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Question steps">
            {steps.map((step, idx) => {
              const isCurrent = !review && step.active;
              return (
                <button
                  key={`${idx}-${step.label}`}
                  aria-selected={isCurrent}
                  className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition enabled:cursor-pointer enabled:hover:[border-color:var(--fg-accent)] disabled:cursor-default disabled:opacity-60"
                  disabled={busy || !canJumpTabs || isCurrent}
                  onClick={() => void run("tab", { action: "step", index: idx })}
                  role="tab"
                  style={
                    isCurrent
                      ? { background: "var(--fg-accent-subtle-bg)", borderColor: "var(--fg-accent)", color: "var(--fg-text)" }
                      : { background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-muted)" }
                  }
                  type="button"
                >
                  <span
                    aria-hidden
                    className="grid h-4 w-4 place-items-center rounded-full text-[10px] font-semibold"
                    style={
                      step.done
                        ? { background: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                        : isCurrent
                          ? { background: "var(--fg-accent)", color: "var(--fg-accent-text)", opacity: 0.85 }
                          : { background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }
                    }
                  >
                    {step.done ? "✓" : idx + 1}
                  </span>
                  <span className="max-w-[140px] truncate">{step.label}</span>
                </button>
              );
            })}
            {choice?.hasSubmitTab && (
              <button
                aria-selected={review}
                className="inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition enabled:cursor-pointer enabled:hover:[border-color:var(--fg-accent)] disabled:cursor-default disabled:opacity-60"
                disabled={busy || !canJumpTabs || review}
                onClick={() => void run("tab", { action: "step", index: steps.length })}
                role="tab"
                style={
                  review
                    ? { background: "var(--fg-accent-subtle-bg)", borderColor: "var(--fg-accent)", color: "var(--fg-text)" }
                    : { background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-muted)" }
                }
                type="button"
              >
                Review
              </button>
            )}
          </div>
        )}

        {/* Question text or Review summary */}
        {review ? (
          <div className="mb-3 mt-2">
            <div className="font-medium">Review your answers</div>
            {choice?.reviewWarning && (
              <div className="mt-1.5 rounded-lg border px-2.5 py-1.5 text-xs" style={{ borderColor: "var(--fg-panel-border)", background: "var(--fg-panel)", color: "var(--fg-text-muted)" }}>
                ⚠ {choice.reviewWarning}
              </div>
            )}
            {choice && choice.reviewSummary.length > 0 ? (
              <div className="mt-2 flex flex-col gap-1.5">
                {choice.reviewSummary.map((entry, idx) => (
                  <div
                    key={`${idx}-${entry.question}`}
                    className="rounded-xl border px-3 py-2 text-sm"
                    style={{ background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)" }}
                  >
                    <div className="text-xs" style={{ color: "var(--fg-text-muted)" }}>{entry.question}</div>
                    <div className="mt-0.5 font-medium" style={{ color: "var(--fg-text)" }}>→ {entry.answer}</div>
                  </div>
                ))}
              </div>
            ) : choice?.question ? (
              <div className="mt-1 whitespace-pre-wrap text-sm" style={{ color: "var(--fg-text-muted)" }}>{choice.question}</div>
            ) : null}
          </div>
        ) : choice?.question ? (
          <div className="mb-2.5 mt-1.5">
            {permission ? (
              <div className="whitespace-pre-wrap font-medium">{choice.question}</div>
            ) : (
              <div className="font-medium [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
                <MarkdownContent content={choice.question} />
              </div>
            )}
            {choice.multi && (
              <div className="mt-0.5 text-xs" style={{ color: "var(--fg-text-muted)" }}>Select all that apply</div>
            )}
          </div>
        ) : !choice ? (
          <pre className="mb-2 mt-1 max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[12px]">
            {dialog || "The session is waiting for input. Open the terminal view to see it."}
          </pre>
        ) : (
          <div className="h-2" />
        )}

        {/* Clickable option rows */}
        {choice && rows.length > 0 && (
          <div className="flex flex-col gap-1.5" role={choice.multi ? "group" : "radiogroup"}>
            {rows.map((i, displayIdx) => {
              const box = choice.checked[i];
              const on = box == null ? null : (flips[i] ?? box);
              const isPending = active === i;
              const dim = busy && !isPending;
              const answered = !choice.multi && choice.answeredOption === i;
              const focused = !busy && !choice.editingFreeText && i === choice.selected && choice.answeredOption == null;
              return (
                <button
                  aria-checked={on == null ? (choice.multi ? undefined : answered) : on}
                  aria-busy={isPending || undefined}
                  className="flex w-full items-start gap-2.5 rounded-xl border px-3 py-2 text-left transition-[transform,background-color,border-color,box-shadow,opacity] duration-150 [background:var(--row-bg)] [border-color:var(--row-border)] enabled:hover:-translate-y-px enabled:hover:[background:var(--fg-accent-subtle-bg)] enabled:hover:[border-color:var(--fg-accent)] enabled:hover:shadow-[0_2px_8px_rgba(0,0,0,0.08)] enabled:active:translate-y-0 enabled:active:scale-[0.99] enabled:cursor-pointer disabled:cursor-default"
                  disabled={busy}
                  key={`${i}-${choice.options[i]}`}
                  onClick={() => pick(i)}
                  role={on != null ? "checkbox" : "radio"}
                  style={{
                    "--row-bg": isPending || answered ? "var(--fg-accent-subtle-bg)" : "var(--fg-panel)",
                    "--row-border": isPending || answered || focused ? "var(--fg-accent)" : "var(--fg-panel-border)",
                    opacity: dim ? 0.45 : 1,
                    color: "var(--fg-text)",
                  } as React.CSSProperties}
                  type="button"
                >
                  {isPending ? (
                    <span
                      aria-hidden
                      className="mt-[3px] h-4 w-4 shrink-0 animate-spin rounded-full border-[1.5px]"
                      style={{ borderColor: "var(--fg-accent)", borderTopColor: "transparent" }}
                    />
                  ) : on != null ? (
                    <span
                      aria-hidden
                      className="mt-[2px] grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[5px] border-[1.5px] text-[11px] font-bold transition-colors"
                      style={
                        on
                          ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                          : { borderColor: "var(--fg-elevated-border)" }
                      }
                    >
                      {on ? "✓" : ""}
                    </span>
                  ) : (
                    <span
                      aria-hidden
                      className="mt-[3px] grid h-4 w-4 shrink-0 place-items-center rounded-full border-[1.5px] transition-colors"
                      style={
                        answered
                          ? { borderColor: "var(--fg-accent)", background: "var(--fg-accent)" }
                          : { borderColor: "var(--fg-elevated-border)" }
                      }
                    >
                      {answered && <span className="h-1.5 w-1.5 rounded-full" style={{ background: "var(--fg-accent-text)" }} />}
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{choice.options[i]}</span>
                    {(isPending || choice.descriptions[i]) && (
                      <span className="mt-0.5 block text-[13px] leading-snug" style={{ color: "var(--fg-text-muted)" }}>
                        {isPending ? "Sending…" : choice.descriptions[i]}
                      </span>
                    )}
                    {!isPending && choice.previews[i] && (
                      <pre
                        className="mt-1.5 max-h-32 overflow-auto whitespace-pre-wrap rounded-lg border px-2.5 py-1.5 font-mono text-[11px] leading-snug"
                        style={{ background: "var(--fg-tool-bg)", borderColor: "var(--fg-tool-border)", color: "var(--fg-text-secondary)" }}
                      >
                        {choice.previews[i]}
                      </pre>
                    )}
                  </span>
                  {displayIdx < 9 && (
                    <span
                      aria-hidden
                      className="mt-[1px] grid h-[20px] min-w-[20px] shrink-0 place-items-center rounded text-[11px] font-medium tabular-nums"
                      style={{ background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
                    >
                      {choice.numbers[i] ?? displayIdx + 1}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Inline custom "Type your own answer" row (never disguised as a fixed option) */}
        {choice && !review && choice.freeText != null && (
          <form
            className="mt-2 flex items-center gap-2 rounded-xl border px-3 py-1.5 transition-colors focus-within:[border-color:var(--fg-accent)]"
            onSubmit={(e) => {
              e.preventDefault();
              submitCustom();
            }}
            style={{
              background: customAnswered || customChecked ? "var(--fg-accent-subtle-bg)" : "var(--fg-panel)",
              borderColor: customAnswered || customChecked || choice.editingFreeText ? "var(--fg-accent)" : "var(--fg-panel-border)",
              opacity: busy && active !== "custom" ? 0.55 : 1,
            }}
          >
            {choice.multi ? (
              <span
                aria-hidden
                className="grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[5px] border-[1.5px] text-[11px] font-bold"
                style={
                  customChecked
                    ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                    : { borderColor: "var(--fg-elevated-border)" }
                }
              >
                {customChecked ? "✓" : ""}
              </span>
            ) : (
              <span
                aria-hidden
                className="grid h-4 w-4 shrink-0 place-items-center rounded-full border-[1.5px]"
                style={
                  customAnswered
                    ? { borderColor: "var(--fg-accent)", background: "var(--fg-accent)" }
                    : { borderColor: "var(--fg-elevated-border)" }
                }
              >
                {customAnswered && <span className="h-1.5 w-1.5 rounded-full" style={{ background: "var(--fg-accent-text)" }} />}
              </span>
            )}
            <input
              aria-label="Type your own answer"
              className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-none placeholder:opacity-60"
              disabled={busy}
              onChange={(e) => setCustomDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  e.currentTarget.blur();
                }
              }}
              placeholder={choice.multi ? "Type your own option…" : "Type your own answer…"}
              style={{ color: "var(--fg-text)" }}
              type="text"
              value={customDraft}
            />
            <button
              aria-busy={active === "custom" || undefined}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-semibold transition enabled:cursor-pointer enabled:hover:brightness-110 enabled:active:scale-[0.97] disabled:cursor-default disabled:opacity-45"
              disabled={busy || !customDraft.trim()}
              style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
              type="submit"
            >
              {active === "custom" && (
                <span
                  aria-hidden
                  className="h-3 w-3 animate-spin rounded-full border-[1.5px]"
                  style={{ borderColor: "var(--fg-accent-text)", borderTopColor: "transparent" }}
                />
              )}
              {choice.multi ? (customChecked ? "Update" : "Add") : "Use answer"}
            </button>
          </form>
        )}

        {/* Review screen footer */}
        {choice && review && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-3 text-[13px]" style={{ color: "var(--fg-text-muted)" }}>
              <button
                className="underline-offset-2 hover:underline disabled:opacity-50"
                disabled={busy}
                onClick={() => void run("nav", { action: "back" })}
                type="button"
              >
                ← Back to edit
              </button>
              {cancelAt >= 0 && (
                <button
                  className="underline-offset-2 hover:underline disabled:opacity-50"
                  disabled={busy}
                  onClick={() => void run("nav", { action: "cancel" })}
                  type="button"
                >
                  Cancel all
                </button>
              )}
            </span>
            <button
              aria-busy={active === "submit" || undefined}
              className="inline-flex items-center gap-2 rounded-xl px-4 py-1.5 text-sm font-semibold transition-[transform,opacity,filter] enabled:cursor-pointer hover:brightness-110 active:scale-[0.97] disabled:opacity-60"
              disabled={busy}
              onClick={() => void run("submit", { action: "submit_review" })}
              style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
              type="button"
            >
              {active === "submit" && (
                <span
                  aria-hidden
                  className="h-3 w-3 animate-spin rounded-full border-[1.5px]"
                  style={{ borderColor: "var(--fg-accent-text)", borderTopColor: "transparent" }}
                />
              )}
              Submit answers
            </button>
          </div>
        )}

        {/* Question card footer: Previous, Chat about this, Multi-select Next/Submit */}
        {choice && !review && (canGoBack || choice.chat != null || choice.multi) && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
            <span className="flex flex-wrap items-center gap-2 text-[13px]" style={{ color: "var(--fg-text-muted)" }}>
              {canGoBack && (
                <button
                  className="underline-offset-2 hover:underline disabled:opacity-50"
                  disabled={busy}
                  onClick={() => void run("nav", { action: "back" })}
                  type="button"
                >
                  ← Previous
                </button>
              )}
              {canGoBack && choice.chat != null && <span aria-hidden>·</span>}
              {choice.chat != null && (
                <button
                  className="underline-offset-2 hover:underline disabled:opacity-50"
                  disabled={busy}
                  onClick={() => void run("chat", { action: "chat" }, focusComposer)}
                  style={{ color: "var(--fg-text-muted)" }}
                  title="Close this question picker and reply in chat instead"
                  type="button"
                >
                  Chat about this instead
                </button>
              )}
            </span>
            {choice.multi && (
              <button
                aria-busy={active === "submit" || undefined}
                className="inline-flex items-center gap-2 rounded-xl px-4 py-1.5 text-sm font-semibold transition-[transform,opacity,filter] enabled:cursor-pointer hover:brightness-110 active:scale-[0.97] disabled:opacity-60"
                disabled={busy}
                onClick={() => void run("submit", { action: "advance" })}
                style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
                type="button"
              >
                {active === "submit" && (
                  <span
                    aria-hidden
                    className="h-3 w-3 animate-spin rounded-full border-[1.5px]"
                    style={{ borderColor: "var(--fg-accent-text)", borderTopColor: "transparent" }}
                  />
                )}
                {advanceLabel} →
              </button>
            )}
          </div>
        )}

        {/* Unparsed fallback */}
        {(!choice || (!rows.length && !review && choice.freeText == null)) && openTerminal && (
          <button
            className="mt-2 rounded-xl border px-3 py-1.5 text-sm transition hover:[background:var(--fg-accent-subtle-bg)] hover:[border-color:var(--fg-accent)]"
            onClick={openTerminal}
            style={{ borderColor: "var(--fg-panel-border)", background: "var(--fg-panel)", color: "var(--fg-text)" }}
            type="button"
          >
            Answer in the terminal
          </button>
        )}
      </div>
    </div>
  );
}
