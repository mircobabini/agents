"use client";
/**
 * Shared markdown edit-variant machinery — the Rich/Code toggle and editor
 * body used by the artifact pane, context-file editor, and workspace file
 * viewer. One implementation so the editing UX can't drift between surfaces;
 * persistence keys stay per-surface so each can keep its own default.
 */
import { useState } from "react";
import { MarkdownRichEditor } from "./markdown-rich-editor";

export type EditVariant = "rich" | "code";

export function useStoredEditVariant(storageKey: string): [EditVariant, (v: EditVariant) => void] {
  const [variant, setVariantState] = useState<EditVariant>(() => {
    try {
      return localStorage.getItem(storageKey) === "code" ? "code" : "rich";
    } catch {
      return "rich";
    }
  });
  const setVariant = (v: EditVariant) => {
    setVariantState(v);
    try { localStorage.setItem(storageKey, v); } catch { /* localStorage unavailable */ }
  };
  return [variant, setVariant];
}

export function EditVariantToggle({
  value,
  onChange,
}: {
  value: EditVariant;
  onChange: (v: EditVariant) => void;
}) {
  return (
    <div
      aria-label="Editor variant"
      className="flex shrink-0 items-center rounded border text-[10px]"
      role="group"
      style={{ borderColor: "var(--fg-elevated-border)" }}
    >
      {(["rich", "code"] as const).map((v) => (
        <button
          aria-pressed={value === v}
          className="px-1.5 py-0.5 capitalize transition"
          key={v}
          onClick={() => onChange(v)}
          style={{
            color: value === v ? "var(--fg-text)" : "var(--fg-text-muted)",
            background: value === v ? "var(--fg-elevated)" : "transparent",
          }}
          type="button"
        >
          {v}
        </button>
      ))}
    </div>
  );
}

/** True for Cmd+S / Ctrl+S with no other modifiers. */
export function isSaveShortcut(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s";
}

export function MarkdownEditorBody({
  variant,
  value,
  onChange,
  onSave,
}: {
  variant: EditVariant;
  value: string;
  onChange: (markdown: string) => void;
  /** Called on Cmd/Ctrl+S inside the editor; the browser's save dialog is suppressed. */
  onSave?: () => void;
}) {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(e) => {
        if (!onSave || !isSaveShortcut(e)) return;
        e.preventDefault();
        onSave();
      }}
    >
      {variant === "rich" ? (
        <MarkdownRichEditor onChange={onChange} value={value} />
      ) : (
        <textarea
          className="min-h-0 flex-1 resize-none bg-transparent p-4 leading-7 outline-none"
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
          style={{
            color: "var(--fg-text)",
            fontFamily: "var(--fg-editor-font, monospace)",
            fontSize: "var(--fg-editor-font-size, 13px)",
          }}
          value={value}
        />
      )}
    </div>
  );
}
