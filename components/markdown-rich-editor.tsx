"use client";

/**
 * MarkdownRichEditor — Notion-style WYSIWYG markdown editor.
 *
 * Wraps TipTap (v3) + StarterKit + tiptap-markdown so the editor reads and
 * writes plain markdown. Source of truth on disk stays markdown — the rich
 * surface is just a presentation layer.
 *
 * Shortcuts (provided by StarterKit + markdown input rules):
 *   - `# `, `## `, `### `  → headings
 *   - `- `, `* `           → bullet list
 *   - `1. `                → ordered list
 *   - `> `                 → blockquote
 *   - ```` ``` ````        → code block
 *   - `**bold**`, `*italic*`, `` `code` ``
 *   - `[text](url)`        → link (typed http(s):// and www. URLs autolink)
 *
 * The parent owns the markdown string and gets change notifications via
 * `onChange`. We don't try to be clever about preserving exact source
 * formatting — tiptap-markdown normalizes round-trips and that's fine for
 * editing flows (the diff is purely cosmetic: list markers, blank lines, etc).
 */

import { useEditor, EditorContent } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
// tiptap-markdown ships ESM with a named export. The .d.ts is wired up but
// the runtime export is a Tiptap Extension, not a constructor — no `new`.
import { Markdown, type MarkdownStorage } from "tiptap-markdown";
import { useEffect, useRef } from "react";

// tiptap-markdown installs a `markdown` storage slot on the editor but
// doesn't ship a module augmentation, so plain `editor.storage.markdown` is
// `unknown` to TypeScript. Augment it here.
declare module "@tiptap/core" {
  interface Storage {
    markdown: MarkdownStorage;
  }
}

type MarkdownRichEditorProps = {
  /** Current markdown content (controlled-ish: re-syncs when the prop changes from outside). */
  value: string;
  /** Fired with the latest markdown serialization on every edit. */
  onChange: (markdown: string) => void;
};

export function MarkdownRichEditor({ value, onChange }: MarkdownRichEditorProps) {
  // Track the last value we serialized out, so an upstream re-render with the
  // exact same string doesn't fight the editor's internal state.
  const lastEmittedRef = useRef<string>(value);

  const editor = useEditor({
    // SSR-safety: this component is "use client" and the parent (ContextFileEditor)
    // already gates on `file` being loaded, but the explicit flag silences
    // hydration warnings if anyone ever tries to render us server-side.
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({
        // Use a single shared link extension (StarterKit ships one).
        link: {
          openOnClick: false,
          autolink: true,
          // Only autolink real URLs; "IDENTITY.md" is a valid domain (.md TLD) to linkify.
          shouldAutoLink: (url: string) => /^(https?:\/\/|www\.)/i.test(url),
          HTMLAttributes: {
            rel: "noopener noreferrer",
            target: "_blank",
          },
        },
        // We want hard breaks via Shift+Enter; default behavior is fine.
      }),
      Markdown.configure({
        html: false,           // don't let raw HTML smuggle through
        tightLists: true,      // closer to Notion/GH rendering
        linkify: false,        // parsing must not rewrite text like "IDENTITY.md" into links
        breaks: false,         // GFM-style: single newline ≠ <br>
        transformPastedText: true,
        transformCopiedText: true,
      }),
    ],
    content: value,
    editorProps: {
      attributes: {
        // These classes are styled in app/globals.css under `.rich-md-editor`.
        class: "rich-md-editor focus:outline-none",
        spellcheck: "true",
      },
    },
    onUpdate: ({ editor }) => {
      const md = editor.storage.markdown.getMarkdown();
      lastEmittedRef.current = md;
      onChange(md);
    },
  });

  // If the `value` prop changes from outside (e.g. file reload, cancel-revert),
  // sync the editor. Compare against the last value we emitted to avoid a
  // feedback loop where every keystroke triggers a re-set.
  useEffect(() => {
    if (!editor) return;
    if (value === lastEmittedRef.current) return;
    // setContent accepts markdown when the Markdown extension is loaded.
    editor.commands.setContent(value, { emitUpdate: false });
    lastEmittedRef.current = value;
  }, [value, editor]);

  return <EditorContent editor={editor} className="flex-1 overflow-y-auto" />;
}
