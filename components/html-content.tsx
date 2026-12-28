"use client";

import { memo, useMemo } from "react";

type HtmlContentProps = {
  content: string;
};

const BLOCKED_TAGS = new Set([
  "SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "LINK", "META", "BASE", "FORM",
]);

/**
 * Does this reply actually contain HTML markup? Models sometimes ignore the
 * HTML format instruction (especially after tool calls) and emit markdown —
 * rendering that through dangerouslySetInnerHTML collapses every newline into
 * a single text blob. Callers use this to fall back to the markdown renderer
 * when a `format: html` message carries no real tags.
 */
const HTML_TAG_RE = /<\/?(p|div|h[1-6]|ul|ol|li|table|thead|tbody|tr|td|th|pre|blockquote|section|article|dl|dt|dd|br|hr|strong|em|b|i|span|code|a|details|summary|figure)\b[^>]*>/i;

export function looksLikeHtmlFragment(text: string): boolean {
  return HTML_TAG_RE.test(text);
}

/**
 * Sanitize an LLM-produced HTML fragment for inline rendering: drop active
 * content (scripts, frames, forms), strip on* handlers and javascript: URLs.
 * Content is model-generated, not user-supplied — this is a belt-and-braces
 * pass, not a hostile-input boundary.
 */
function sanitizeHtml(html: string): string {
  if (typeof window === "undefined") return "";
  const doc = new DOMParser().parseFromString(html, "text/html");
  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      if (BLOCKED_TAGS.has(child.tagName)) {
        child.remove();
        continue;
      }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim().toLowerCase();
        if (name.startsWith("on") || ((name === "href" || name === "src" || name === "xlink:href") && value.startsWith("javascript:"))) {
          child.removeAttribute(attr.name);
        }
      }
      walk(child);
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

function HtmlContentImpl({ content }: HtmlContentProps) {
  const clean = useMemo(() => sanitizeHtml(content), [content]);
  return (
    <div
      className="agents-html-message space-y-3 [&_a]:underline [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:font-semibold [&_li]:ml-4 [&_ol]:list-decimal [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_ul]:list-disc"
      style={{ borderColor: "var(--fg-elevated-border)" }}
      dangerouslySetInnerHTML={{ __html: clean }}
    />
  );
}

export const HtmlContent = memo(HtmlContentImpl);
