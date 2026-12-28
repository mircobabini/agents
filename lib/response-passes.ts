/**
 * Response passes — post-generation filters that review/rewrite the final
 * assistant reply before it's presented as canonical.
 *
 * One pass today:
 *   verification — cheap classifier decides if the reply makes testable
 *     claims; if so a reviewer LLM flags concrete problems and (once) a
 *     reviser produces a corrected reply. The reviewer returns strict issues
 *     JSON, and the pass fails open on any error.
 *
 * The chat route runs it after the model stream completes and, when the
 * reply changed, writes a persisted `data-pass-result` part the client
 * renders INSTEAD of the streamed text parts.
 *
 * Message format (markdown | html | auto) is NOT a post-pass: it's resolved
 * up front (resolveMessageFormat) — "auto" asks the cheap router classifier
 * whether the *request* wants HTML — and the agent is instructed to write
 * in that format directly. The route stamps a persisted `data-message-format`
 * part so the client (live + history) knows how to render the text parts.
 */

import { generateText } from "ai";
import { getLanguageModel } from "./providers";
import { getChatClassifierModelId, isClassifierAvailable } from "./models";
import { getDb } from "./db";
import { isFeatureEnabled } from "./features";

export const PASS_RESULT_PART_TYPE = "data-pass-result" as const;
export const MESSAGE_FORMAT_PART_TYPE = "data-message-format" as const;
export const VERIFICATION_PART_TYPE = "data-verification" as const;

/** Persisted whenever the verification pass is enabled — the debug footer
 * shows the outcome even when nothing changed. */
export type VerificationInfo = {
  outcome: "skipped" | "clean" | "revised" | "error";
  issues: number;
  blockIssues: number;
};

export type MessageFormat = "markdown" | "html" | "auto";

export type ResponsePassSettings = {
  verificationPass: boolean;
  messageFormat: MessageFormat;
};

/** Carried in the persisted data-pass-result part. */
export type PassResultData = {
  /** Final reply text — supersedes the message's streamed text parts. */
  text: string;
  /** How the client should render `text`. */
  format: "markdown" | "html";
  /** Which passes changed the reply (for debug surfacing). */
  passes: string[];
};

export type PassContext = {
  /** Model that generated the draft — also used for revise/rewrite calls. */
  modelId: string;
  /** Latest user message text, for grounding the reviewer. */
  userText: string;
  /** Format the reply was written in — a revised reply renders the same way. */
  format: "markdown" | "html";
  /** Surface a live status line to the user ("Verifying this answer…"). */
  notify: (text: string) => void;
  signal?: AbortSignal;
};

const VALID_FORMATS: MessageFormat[] = ["markdown", "html", "auto"];

export function getResponsePassSettings(email: string): ResponsePassSettings {
  const row = getDb()
    .prepare("SELECT verification_pass, message_format FROM users WHERE email = ?")
    .get(email) as { verification_pass?: number; message_format?: string } | undefined;
  const format = (row?.message_format || "markdown") as MessageFormat;
  // A user's saved choice only counts while its feature is on (lib/features.ts).
  return {
    verificationPass: !!row?.verification_pass && isFeatureEnabled("chat.verification"),
    messageFormat: VALID_FORMATS.includes(format) && isFeatureEnabled("chat.html_replies") ? format : "markdown",
  };
}

function extractJsonObject(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("no JSON object in response");
  return JSON.parse(text.slice(start, end + 1));
}

function classifierAvailable(): boolean {
  return isClassifierAvailable(getChatClassifierModelId());
}

async function classify(prompt: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const model = await getLanguageModel(getChatClassifierModelId());
  const { text } = await generateText({
    model,
    temperature: 0,
    maxOutputTokens: 200,
    abortSignal: signal,
    prompt,
  });
  return extractJsonObject(text);
}

// ── Verification pass ──

type ReviewIssue = { type: string; severity: "block" | "warn"; description: string; fix_hint: string };

async function needsVerification(draft: string, userText: string, signal?: AbortSignal): Promise<boolean> {
  if (!classifierAvailable()) return false;
  const verdict = await classify(
    [
      "Decide whether this assistant reply warrants a verification pass before the user sees it.",
      "",
      "Answer verify=true only when the reply asserts specific factual claims that could be wrong",
      "and would mislead if wrong: technical facts, prices/figures, dates, API/product behavior,",
      "claims about what some code or system does, medical/legal/financial specifics.",
      "Answer verify=false for: chit-chat, opinions, creative writing, brainstorming, questions",
      "back to the user, summaries of content the user provided, or anything with no testable claims.",
      "",
      "User asked:",
      userText.slice(0, 1500) || "(unknown)",
      "",
      "Assistant reply:",
      draft.slice(0, 6000),
      "",
      'Respond with JSON only: {"verify": true|false, "reason": "short reason"}',
    ].join("\n"),
    signal,
  );
  return verdict.verify === true;
}

async function reviewDraft(
  draft: string,
  userText: string,
  modelId: string,
  signal?: AbortSignal,
): Promise<{ issues: ReviewIssue[]; needsRevision: boolean }> {
  const model = await getLanguageModel(modelId);
  const { text } = await generateText({
    model,
    temperature: 0,
    maxOutputTokens: 1200,
    abortSignal: signal,
    system: [
      "You are a strict reviewer checking a draft assistant reply before it reaches the user.",
      "Only flag concrete problems. Do not rewrite the draft. Do not grade style or tone.",
      "",
      "Flag the draft when it:",
      "- states a specific fact, figure, date, or behavior with confidence that is likely wrong or unverifiable",
      "- presents speculation or a plausible-sounding guess as established fact",
      "- contradicts itself",
      "- answers a different question than the user asked while sounding authoritative",
      "",
      "Severity:",
      '- "block": concretely wrong or misleading — must be fixed before the user sees it.',
      '- "warn": defensible but worth hedging or double-checking.',
      "",
      "Output strict JSON only:",
      '{"issues":[{"type":"wrong_fact|unsupported_claim|contradiction|off_target","severity":"block|warn","description":"...","fix_hint":"one sentence"}],"needs_revision":true|false}',
      "",
      'needs_revision is true if and only if at least one issue has severity "block".',
      "Do not invent issues. Err on the side of clean when the draft is fine.",
    ].join("\n"),
    prompt: `User asked:\n${userText.slice(0, 3000) || "(unknown)"}\n\nDraft reply to review:\n${draft}`,
  });
  const verdict = extractJsonObject(text);
  const issues = Array.isArray(verdict.issues) ? (verdict.issues as ReviewIssue[]) : [];
  return { issues, needsRevision: verdict.needs_revision === true && issues.some((i) => i.severity === "block") };
}

async function reviseDraft(
  draft: string,
  userText: string,
  issues: ReviewIssue[],
  modelId: string,
  signal?: AbortSignal,
): Promise<string> {
  const model = await getLanguageModel(modelId);
  const feedback = issues
    .map((iss, i) => `${i + 1}. [${iss.severity}] ${iss.type}: ${iss.description}\n   Fix: ${iss.fix_hint}`)
    .join("\n");
  const { text } = await generateText({
    model,
    maxOutputTokens: 4000,
    abortSignal: signal,
    system: [
      "You revise an assistant reply that a reviewer flagged. Address every reviewer item:",
      "remove or correct wrong claims, hedge what can't be verified, keep everything that was fine.",
      "Preserve the original voice, formatting, and length where possible.",
      "Return ONLY the corrected reply text — no preamble, no commentary on the changes.",
    ].join("\n"),
    prompt: `User asked:\n${userText.slice(0, 3000) || "(unknown)"}\n\nOriginal reply:\n${draft}\n\nReviewer feedback — address each item:\n${feedback}`,
  });
  return text.trim();
}

// ── Message format (resolved up front, not a post-pass) ──

/**
 * Resolve the format the agent should write its reply in. "auto" runs the
 * cheap router classifier over the user's request; falls back to markdown
 * when the classifier is unavailable or errs.
 */
export type ConversationMessage = { role: "user" | "assistant"; content: string };

// Same shape the auto-model router feeds its classifier: last 8 turns,
// whitespace-collapsed, 800 chars each.
function buildConversationContext(messages: ConversationMessage[]): string {
  if (messages.length === 0) return "(no prior conversation)";
  return messages
    .slice(-8)
    .map((m) => `${m.role.toUpperCase()}: ${m.content.replace(/\s+/g, " ").trim().slice(0, 800)}`)
    .join("\n");
}

export async function resolveMessageFormat(
  settings: ResponsePassSettings,
  userText: string,
  conversation: ConversationMessage[] = [],
  signal?: AbortSignal,
): Promise<"markdown" | "html"> {
  if (settings.messageFormat !== "auto") return settings.messageFormat;
  if (!classifierAvailable()) return "markdown";
  try {
    const verdict = await classify(
      [
        "Decide whether the answer to this user request would be meaningfully better presented",
        "as rich HTML instead of markdown. Answer html=true only when the answer would clearly",
        "benefit from HTML structure: comparison tables, multi-section layouts, styled callouts,",
        "definition lists, step cards, visual formatting. Answer html=false for plain prose,",
        "short answers, code-centric replies, casual conversation, or anything markdown renders well.",
        "Requests that build on the conversation (\"now show that as a table\", \"format it nicely\")",
        "should be judged against what's being reformatted, not the literal words alone.",
        "",
        "Recent conversation:",
        buildConversationContext(conversation),
        "",
        "Latest user request:",
        userText.slice(0, 3000) || "(empty)",
        "",
        'Respond with JSON only: {"html": true|false, "reason": "short reason"}',
      ].join("\n"),
      signal,
    );
    return verdict.html === true ? "html" : "markdown";
  } catch {
    return "markdown";
  }
}

/** System-prompt instruction for the resolved format. */
export function formatInstruction(format: "markdown" | "html"): string {
  if (format === "html") {
    return [
      "## Reply format: HTML",
      "Write your reply as a polished HTML fragment, not markdown. Use the structure that presents",
      "the content best: headings, tables, definition lists, styled callouts.",
      "Rules:",
      "- Body fragment only: no <html>, <head>, <body>, doctype, or markdown code fences around the reply.",
      "- No <script>, <style>, <iframe>, forms, event handlers, or external resources.",
      "- Inline style attributes are allowed but keep them minimal; the host page provides typography.",
      "- Links must be visibly underlined: style every <a> with text-decoration: underline unless",
      "  there is a strong design reason not to. A link the reader can't spot is a broken link.",
      "- Code samples still go in <pre><code> blocks.",
      "- NO markdown syntax anywhere in the reply: no **bold**, no `backticks`, no |---| tables,",
      "  no # headings. Use <strong>, <code>, <table>, <h3> instead. Paragraphs go in <p> tags.",
      "- This applies to EVERY reply in the conversation, including replies after tool calls —",
      "  finishing a tool loop does not switch you back to markdown.",
    ].join("\n");
  }
  return "## Reply format: Markdown\nWrite your reply in GitHub-flavored markdown. Do not reply with raw HTML markup.";
}

// ── Orchestrator ──

/**
 * Run enabled passes over the final draft. Returns a PassResultData when a
 * pass changed the reply, null when the streamed text stands as-is. Every
 * step fails open: an error in a pass logs and skips it.
 */
export async function runResponsePasses(
  draft: string,
  settings: ResponsePassSettings,
  ctx: PassContext,
): Promise<{ result: PassResultData | null; verification: VerificationInfo | null }> {
  let text = draft;
  const passes: string[] = [];
  let verification: VerificationInfo | null = null;

  if (settings.verificationPass) {
    try {
      if (await needsVerification(text, ctx.userText, ctx.signal)) {
        ctx.notify("Verifying this answer…");
        const { issues, needsRevision } = await reviewDraft(text, ctx.userText, ctx.modelId, ctx.signal);
        const blockIssues = issues.filter((i) => i.severity === "block").length;
        verification = { outcome: "clean", issues: issues.length, blockIssues };
        if (needsRevision) {
          ctx.notify("Revising the answer…");
          const revised = await reviseDraft(text, ctx.userText, issues, ctx.modelId, ctx.signal);
          if (revised) {
            text = revised;
            passes.push("verification");
            verification.outcome = "revised";
          }
        }
      } else {
        verification = { outcome: "skipped", issues: 0, blockIssues: 0 };
      }
    } catch (err) {
      console.warn("[response-passes] verification pass failed:", (err as Error).message);
      verification = { outcome: "error", issues: 0, blockIssues: 0 };
    }
  }

  const result = passes.length === 0 ? null : { text, format: ctx.format, passes };
  return { result, verification };
}
