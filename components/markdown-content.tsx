"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { type ComponentProps, type ReactNode, createContext, memo, useContext, useState } from "react";
import { DataChart, parseChartSpec } from "./data-chart";
import { useFeatures } from "@/lib/features-client";
import { SESSION_DECISIONS_FEATURE } from "@/lib/orchestrator/flags";
import { parseDecisionBlock, parseResolveBlock } from "@/lib/orchestrator/parser";
import { DecisionInlineChip, DecisionResolveInlineChip } from "./orchestrator/decision-chip";

/** True inside a decision-card agent chat (orchestrator.session_decisions), so its decision fences render as chips. */
export const DecisionCardsChatContext = createContext(false);

type MarkdownContentProps = {
  content: string;
};

function CodeCopyButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  function handleCopy() {
    navigator.clipboard.writeText(code).catch(() => {
      const ta = document.createElement("textarea");
      ta.value = code;
      ta.style.cssText = "position:fixed;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    });
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <button
      className="rounded p-1 transition hover:opacity-70"
      onClick={handleCopy}
      style={{ color: "var(--fg-text-dim)" }}
      title={copied ? "Copied!" : "Copy code"}
      type="button"
    >
      {copied ? (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" /></svg>
      ) : (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><rect height="13" rx="2" width="13" x="9" y="9" /><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" strokeLinecap="round" strokeLinejoin="round" /></svg>
      )}
    </button>
  );
}

function extractText(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map(extractText).join("");
  if (children && typeof children === "object" && "props" in children) {
    return extractText((children as { props: { children?: ReactNode } }).props.children);
  }
  return "";
}

function MarkdownContentImpl({ content }: MarkdownContentProps) {
  const features = useFeatures();
  const cardsChat = useContext(DecisionCardsChatContext);
  // Decision fences render as chips everywhere under the orchestrator flag, and in decision-card chats under the session flag.
  const orchestratorOn = features.isEnabled("orchestrator") || (cardsChat && features.isEnabled(SESSION_DECISIONS_FEATURE));
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        p: ({ children }) => (
          <p className="mb-3 last:mb-0 leading-7 [overflow-wrap:anywhere]">{children}</p>
        ),
        h1: ({ children }) => (
          <h1 className="mb-3 mt-5 text-xl font-semibold" style={{ color: "var(--fg-text)" }}>{children}</h1>
        ),
        h2: ({ children }) => (
          <h2 className="mb-3 mt-4 text-lg font-semibold" style={{ color: "var(--fg-text)" }}>{children}</h2>
        ),
        h3: ({ children }) => (
          <h3 className="mb-2 mt-3 text-base font-semibold" style={{ color: "var(--fg-text)" }}>{children}</h3>
        ),
        ul: ({ children }) => (
          <ul className="mb-3 ml-5 list-disc space-y-1">{children}</ul>
        ),
        ol: ({ children }) => (
          <ol className="mb-3 ml-5 list-decimal space-y-1">{children}</ol>
        ),
        li: ({ children }) => <li className="leading-7 [overflow-wrap:anywhere]">{children}</li>,
        a: ({ href, children }) => (
          <a
            className="underline underline-offset-2 hover:opacity-80"
            href={href}
            rel="noopener noreferrer"
            style={{ color: "var(--fg-accent-subtle-text)" }}
            target="_blank"
          >
            {children}
          </a>
        ),
        strong: ({ children }) => (
          <strong className="font-semibold" style={{ color: "var(--fg-text)" }}>{children}</strong>
        ),
        em: ({ children }) => (
          <em className="italic" style={{ color: "var(--fg-text-secondary)" }}>{children}</em>
        ),
        blockquote: ({ children }) => (
          <blockquote className="mb-3 border-l-2 pl-4 italic" style={{ borderColor: "var(--fg-accent-subtle-border)", color: "var(--fg-text-secondary)" }}>
            {children}
          </blockquote>
        ),
        code: (props: ComponentProps<"code">) => {
          const { className, children, ...rest } = props;
          const isInline = !className;
          if (isInline) {
            return (
              <code
                className="rounded px-1.5 py-0.5 text-[13px] font-mono [overflow-wrap:anywhere] [box-decoration-break:clone] [-webkit-box-decoration-break:clone]"
                style={{ background: "var(--fg-elevated)", color: "var(--fg-accent-subtle-text)" }}
                {...rest}
              >
                {children}
              </code>
            );
          }
          const language = className?.replace("language-", "") || "";
          const codeText = extractText(children).replace(/\n$/, "");
          if (language === "chart") {
            const spec = parseChartSpec(codeText);
            if (spec) return <DataChart spec={spec} />;
            // fall through to a normal code block if the JSON is malformed
          }
          if (orchestratorOn && language === "decision") {
            const spec = parseDecisionBlock(codeText);
            if (spec) return <DecisionInlineChip spec={spec} />;
          }
          if (orchestratorOn && language === "decision-resolve") {
            const spec = parseResolveBlock(codeText);
            if (spec) return <DecisionResolveInlineChip spec={spec} />;
          }
          return (
            <div className="group/code mb-3 overflow-hidden rounded-xl border" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-tool-bg)" }}>
              <div className="flex items-center justify-between border-b px-3 py-1.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
                <span className="text-[11px] uppercase tracking-widest" style={{ color: "var(--fg-text-dim)" }}>
                  {language || "code"}
                </span>
                <CodeCopyButton code={codeText} />
              </div>
              <pre className="overflow-x-auto p-4">
                <code
                  className="text-[13px] font-mono leading-6"
                  style={{ color: "var(--fg-text-secondary)" }}
                  {...rest}
                >
                  {children}
                </code>
              </pre>
            </div>
          );
        },
        pre: ({ children }) => <>{children}</>,
        table: ({ children }) => (
          <div className="mb-3 overflow-x-auto rounded-xl border" style={{ borderColor: "var(--fg-elevated-border)" }}>
            <table className="w-full text-sm">{children}</table>
          </div>
        ),
        th: ({ children }) => (
          <th className="border-b px-3 py-2 text-left font-semibold" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text)" }}>
            {children}
          </th>
        ),
        td: ({ children }) => (
          <td className="border-b px-3 py-2" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-secondary)" }}>
            {children}
          </td>
        ),
        hr: () => <hr className="my-4" style={{ borderColor: "var(--fg-elevated-border)" }} />,
      }}
    >
      {content}
    </ReactMarkdown>
  );
}

// Only prop is the `content` string, so a shallow-compare memo prevents
// completed messages from re-parsing markdown on every streaming frame.
export const MarkdownContent = memo(MarkdownContentImpl);
