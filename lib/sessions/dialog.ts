import { MAX_SESSION_MESSAGE_CHARS } from "./limits.js";

/** Longest typed answer the answer route accepts (a long one reaches the dialog as a file). */
export const DIALOG_ANSWER_MAX_CHARS = MAX_SESSION_MESSAGE_CHARS;

export type StructuredQuestionOption = {
  label: string;
  description?: string | null;
  preview?: string | null;
};

export type StructuredQuestion = {
  id?: string;
  header: string;
  question: string;
  multiSelect: boolean;
  options: StructuredQuestionOption[];
};

export type DialogStep = {
  label: string;
  done: boolean;
  active: boolean;
};

export type FreeTextMode = "claude_inline" | "codex_notes" | "agy_write_in" | "generic";

export type DialogChoice = {
  /** Text above the options (the question), or "" when there is none. */
  question: string;
  /** Short tab/section header for the current question, or null. */
  header: string | null;
  options: string[];
  /** Per option: its description line(s), or null. */
  descriptions: (string | null)[];
  /** Per option: optional markdown/code preview from structured tool input, or null. */
  previews: (string | null)[];
  /** Per option: the digit that picks it, or null when the list isn't numbered. */
  numbers: (number | null)[];
  /** Index of the currently highlighted option row in the TUI. */
  selected: number;
  /** True when the TUI highlight is on an unnumbered multi-select Next/Submit row. */
  selectedSubmitRow: boolean;
  /** Option already chosen on a single-select tab (marked with ✔ when revisiting), or null. */
  answeredOption: number | null;
  /** Index of the free-text option ("Type something.", "None of the above", "Write-in..."), or null. */
  freeText: number | null;
  /** Text already present in the free-text row (e.g. a previous custom answer), or null. */
  freeTextValue: string | null;
  /** Harness-specific input protocol for custom free-text answers. */
  freeTextMode: FreeTextMode | null;
  /** True when the terminal's keyboard focus is inside a text box (digits would type into it). */
  editingFreeText: boolean;
  /** Index of "Chat about this" (declines the question so you can reply), or null. */
  chat: number | null;
  /** Per option: checkbox state in a multi-select question, or null. */
  checked: (boolean | null)[];
  /** True for a multi-select question (checkbox options). */
  multi: boolean;
  /** Key that toggles a checkbox in multi-select ("Enter" for Claude, "Space" for Antigravity). */
  multiToggleKey: "Enter" | "Space";
  /** The multi-select's advance row ("Next" / "Submit"), or null. */
  submitLabel: string | null;
  /** True on Claude's multi-question Review screen ("Submit answers" / "Cancel"). */
  review: boolean;
  /** Parsed Q&A recap items on the Review screen. */
  reviewSummary: { question: string; answer: string }[];
  /** Warning line on the Review screen (e.g. unanswered questions), or null. */
  reviewWarning: string | null;
  /** Question tabs ("☐ Toppings  ☒ Size", or "Question 1/2"), without the final Submit tab. */
  steps: DialogStep[];
  /** True when the harness has a dedicated final Submit/Review tab after `steps`. */
  hasSubmitTab: boolean;
  /** 0-based active tab index (equals `steps.length` on Claude's Review tab), or null. */
  activeStep: number | null;
  /** Harness id when known (claude, codex, agy, pi). */
  harness: string | null;
  /** "permission" for approve/deny prompts, "question" for agent questions, else "other". */
  kind: "permission" | "question" | "other";
};

export type ParseDialogMeta = {
  harness?: string | null;
  pendingQuestions?: StructuredQuestion[] | null;
  activeTab?: number | null;
};

export type DialogAction =
  | { type: "pick"; index: number }
  | { type: "custom"; text: string }
  | { type: "step"; index: number }
  | { type: "advance" }
  | { type: "back" }
  | { type: "submit_review" }
  | { type: "cancel" }
  | { type: "chat" };

export type DialogInputStep = string | { text: string } | { pauseMs: number };

const MARK = /^\s*[❯›>]\s+\S/;
const NUMBERED = /^\s*(?:[❯›>]\s*)?(\d+)[.)]\s+(\S.*)$/;
const FOOTER =
  /(Enter to (?:select|confirm)|Esc to cancel|to navigate|ctrl\+g to\b|edit in Vim\b|tab to add notes|tab or esc to clear notes|enter to submit (?:answer|all)|esc to interrupt|↑\/↓\s*Navigate|enter\s+Select|space\s+Toggle|enter\s+Submit|esc\s+(?:Skip|Back))/i;
const CHECKBOX = /^\[([ ✔✓xX×])\]\s+(.*)$/;
const ADVANCE = /^\s*(?:[❯›>]\s*)?(Next|Submit)\s*$/;
// A header row made only of question tabs: "←  ☐ Toppings  ☒ Size  ✔ Submit  →" or a lone "☐ Color".
const TABS = /^\s*(?:←\s*)?(?:[☐☒✔]\s*[^☐☒✔←→]+?\s*)+(?:→)?\s*$/;
const CODEX_HEADER = /^\s*Question\s+(\d+)\/(\d+)(?:\s*\((\d+)\s+unanswered\))?\s*$/i;
const AGY_HEADER = /^\s*Question\s+(\d+)\/(\d+):\s*(.+?)\s*$/i;
const AGY_YOUR_ANSWER = /^\s*Your answer:\s*(.*)$/i;
const CLAUDE_PLACEHOLDER = /^type something\.?$/i;
const AGY_PLACEHOLDER = /^write-in\.{0,3}$/i;
const CODEX_PLACEHOLDER = /^none of the above$/i;

export function normDialogQuestion(s: string): string {
  return s
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const normText = normDialogQuestion;

function parseClaudeSteps(lines: string[]): { steps: DialogStep[]; hasSubmitTab: boolean } {
  const row = lines.find((l) => TABS.test(l) && /[☐☒]/.test(l));
  if (!row) return { steps: [], hasSubmitTab: false };
  const matches = [...row.matchAll(/([☐☒✔])\s*([^☐☒✔←→]+)/g)];
  const hasSubmitTab = matches.some((m) => m[1] === "✔");
  const steps = matches
    .filter((m) => m[1] !== "✔")
    .map((m) => ({ label: m[2].trim(), done: m[1] === "☒", active: false }));
  return { steps, hasSubmitTab };
}

function parseReviewRecap(question: string): { summary: { question: string; answer: string }[]; warning: string | null } {
  const summary: { question: string; answer: string }[] = [];
  let warning: string | null = null;
  let currentQ: string | null = null;
  for (const rawLine of question.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^⚠\s*/.test(line)) {
      warning = line.replace(/^⚠\s*/, "").trim();
      continue;
    }
    if (/^[●•]\s+/.test(line)) {
      currentQ = line.replace(/^[●•]\s+/, "").trim();
      continue;
    }
    if (/^→\s+/.test(line) && currentQ) {
      summary.push({ question: currentQ, answer: line.replace(/^→\s+/, "").trim() });
      currentQ = null;
    }
  }
  return { summary, warning };
}

type ScreenHints = {
  claudeVimHint: boolean;
  codexNotesOpen: boolean;
  codexHint: boolean;
  agyWriteInOpen: boolean;
  agySpaceToggle: boolean;
  agyHint: boolean;
  codexNotesValue: string | null;
  agyAnswerValue: string | null;
  stepFraction: { current: number; total: number } | null;
};

function detectHints(all: string[], meta?: ParseDialogMeta): ScreenHints {
  const full = all.join("\n");
  const claudeVimHint = /\bctrl\+g to\b/i.test(full) || /\bedit in Vim\b/i.test(full);
  const codexNotesOpen = /\btab or esc to clear notes\b/i.test(full);
  const codexHint =
    meta?.harness === "codex" ||
    codexNotesOpen ||
    /\btab to add notes\b/i.test(full) ||
    all.some((l) => CODEX_HEADER.test(l));
  const agyWriteInOpen = /\benter\s+Submit\s*·\s*esc\s+Back\b/i.test(full) || all.some((l) => AGY_YOUR_ANSWER.test(l));
  const agySpaceToggle = /\bspace\s+Toggle\b/i.test(full);
  const agyHint =
    meta?.harness === "agy" ||
    agyWriteInOpen ||
    agySpaceToggle ||
    all.some((l) => AGY_HEADER.test(l));

  let stepFraction: { current: number; total: number } | null = null;
  let agyAnswerValue: string | null = null;
  for (const l of all) {
    const cm = CODEX_HEADER.exec(l);
    if (cm && !stepFraction) stepFraction = { current: Number(cm[1]) - 1, total: Number(cm[2]) };
    const am = AGY_HEADER.exec(l);
    if (am && !stepFraction) stepFraction = { current: Number(am[1]) - 1, total: Number(am[2]) };
    const ym = AGY_YOUR_ANSWER.exec(l);
    if (ym) agyAnswerValue = ym[1].trim() || null;
  }

  let codexNotesValue: string | null = null;
  if (codexNotesOpen) {
    // Below the numbered options, Codex renders "› Add notes" or "› <typed text>".
    for (let i = all.length - 1; i >= 0; i--) {
      const l = all[i];
      if (FOOTER.test(l) || !l.trim()) continue;
      if (NUMBERED.test(l)) break;
      const m = /^\s*›\s+(.*)$/.exec(l);
      if (m) {
        const val = m[1].trim();
        codexNotesValue = val && !/^add notes$/i.test(val) ? val : null;
        break;
      }
    }
  }

  return {
    claudeVimHint,
    codexNotesOpen,
    codexHint,
    agyWriteInOpen,
    agySpaceToggle,
    agyHint,
    codexNotesValue,
    agyAnswerValue,
    stepFraction,
  };
}

/**
 * Pull a TUI choice list out of a blocked dialog: numbered lists (Claude Code,
 * Codex, Antigravity, permission prompts) or one "❯" line among indented siblings.
 * Optional `meta` enriches with ANSI active tab and structured JSONL questions.
 */
export function parseDialogOptions(dialog: string | null, meta?: ParseDialogMeta): DialogChoice | null {
  if (!dialog) return null;
  const all = dialog.split("\n");
  const hints = detectHints(all, meta);
  const { steps: claudeSteps, hasSubmitTab } = parseClaudeSteps(all);

  // Strip tab bar, footers, Codex/Antigravity progress headers, and open write-in/notes input lines.
  const lines: string[] = [];
  for (const rawLine of all) {
    if (TABS.test(rawLine) && /[☐☒✔]/.test(rawLine)) continue;
    if (FOOTER.test(rawLine)) continue;
    if (CODEX_HEADER.test(rawLine)) continue;
    if (AGY_YOUR_ANSWER.test(rawLine)) continue;
    const am = AGY_HEADER.exec(rawLine);
    if (am) {
      lines.push(am[3]);
      continue;
    }
    if (hints.codexNotesOpen && /^\s*›\s+/.test(rawLine) && !NUMBERED.test(rawLine)) continue;
    lines.push(rawLine);
  }

  const numbered = lines.map((l) => NUMBERED.exec(l));
  if (numbered.filter(Boolean).length >= 2) {
    return parseNumbered(lines, numbered, claudeSteps, hasSubmitTab, hints, meta);
  }

  const at = lines.findIndex((l) => MARK.test(l));
  if (at < 0) return null;
  const isOption = (l: string) => MARK.test(l) || /^\s{2,}\S/.test(l);
  let start = at;
  while (start > 0 && isOption(lines[start - 1]) && lines[start - 1].trim()) start--;
  let end = at;
  while (end + 1 < lines.length && isOption(lines[end + 1]) && lines[end + 1].trim()) end++;
  const options = lines
    .slice(start, end + 1)
    .map((l) => l.replace(/^\s*[❯›>]?\s*/, "").replace(/^\d+[.)]\s*/, "").trim());
  if (options.length < 2) return null;
  return finish(
    questionOf(lines.slice(0, start)),
    options,
    options.map(() => null),
    options.map(() => null),
    at - start,
    false,
    null,
    claudeSteps,
    hasSubmitTab,
    hints,
    meta,
  );
}

function parseNumbered(
  lines: string[],
  numbered: (RegExpExecArray | null)[],
  claudeSteps: DialogStep[],
  hasSubmitTab: boolean,
  hints: ScreenHints,
  meta?: ParseDialogMeta,
): DialogChoice {
  const options: string[] = [];
  const descriptions: (string | null)[] = [];
  const numbers: (number | null)[] = [];
  let selected = 0;
  let selectedSubmitRow = false;
  let first = -1;
  let submitLabel: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const m = numbered[i];
    if (m) {
      if (first < 0) first = i;
      if (MARK.test(lines[i])) selected = options.length;
      let label = m[2].trim();
      let desc: string | null = null;
      // Codex places option descriptions inline to the right, separated by 2+ spaces.
      if (hints.codexHint) {
        const inline = /^(.*?)\s{2,}(\S.*)$/.exec(label);
        if (inline) {
          label = inline[1].trim();
          desc = inline[2].trim();
        }
      }
      options.push(label);
      numbers.push(Number(m[1]));
      descriptions.push(desc);
      continue;
    }
    const t = lines[i].trim();
    const adv = options.length ? ADVANCE.exec(lines[i]) : null;
    if (adv && options.some((o) => CHECKBOX.test(o))) {
      submitLabel = adv[1];
      if (MARK.test(lines[i])) selectedSubmitRow = true;
      continue;
    }
    // Indented lines under an option describe it.
    if (options.length && t && !FOOTER.test(t) && /^\s{3,}\S/.test(lines[i])) {
      const k = options.length - 1;
      descriptions[k] = descriptions[k] ? `${descriptions[k]} ${t}` : t;
    }
  }

  return finish(
    questionOf(lines.slice(0, first)),
    options,
    descriptions,
    numbers,
    selected,
    selectedSubmitRow,
    submitLabel,
    claudeSteps,
    hasSubmitTab,
    hints,
    meta,
  );
}

function questionOf(lines: string[]): string {
  return lines.map((l) => l.trim()).filter(Boolean).join("\n");
}

/** A tapped row's label still names the row at its index (equal, or one is a truncated prefix of the other). */
export function sameOptionLabel(onScreen: string, tapped: string): boolean {
  return normText(onScreen) === normText(tapped) || optionMatchesLabel(onScreen, tapped) || optionMatchesLabel(tapped, onScreen);
}

function optionMatchesLabel(screenLabel: string, fullLabel: string): boolean {
  const s = normText(screenLabel).replace(/(?:\.{3}|…)$/, "").trim();
  const f = normText(fullLabel);
  if (!s || !f) return false;
  return f === s || f.startsWith(s) || s.startsWith(f);
}

function matchPendingQuestion(
  question: string,
  options: string[],
  pendingQuestions: StructuredQuestion[] | null | undefined,
  activeStep: number | null,
  review: boolean,
): { matched: StructuredQuestion; index: number } | null {
  if (!pendingQuestions?.length || review) return null;
  const qNorm = normText(question);

  const fits = (cand: StructuredQuestion): boolean => {
    const candQ = normText(cand.question);
    const questionMatches =
      !!qNorm &&
      !!candQ &&
      (candQ === qNorm || candQ.includes(qNorm) || qNorm.includes(candQ));
    const sharedOpts = cand.options.filter((o) => options.some((opt) => optionMatchesLabel(opt, o.label))).length;
    // When the screen has question text, require it to match so two questions sharing Yes/No options can't cross-match.
    if (qNorm) return questionMatches && (sharedOpts >= 1 || cand.options.length === 0);
    return cand.options.length > 0 && sharedOpts >= Math.min(2, cand.options.length);
  };

  if (activeStep != null && activeStep >= 0 && activeStep < pendingQuestions.length) {
    if (fits(pendingQuestions[activeStep])) return { matched: pendingQuestions[activeStep], index: activeStep };
  }
  for (let i = 0; i < pendingQuestions.length; i++) {
    if (fits(pendingQuestions[i])) return { matched: pendingQuestions[i], index: i };
  }
  return null;
}

function finish(
  rawQuestion: string,
  raw: string[],
  rawDescriptions: (string | null)[],
  numbers: (number | null)[],
  selected: number,
  selectedSubmitRow: boolean,
  submitLabel: string | null,
  claudeSteps: DialogStep[],
  hasSubmitTab: boolean,
  hints: ScreenHints,
  meta?: ParseDialogMeta,
): DialogChoice {
  const boxes = raw.map((o) => CHECKBOX.exec(o));
  const rawUnboxed = raw.map((o, i) => (boxes[i] ? boxes[i]![2].trim() : o));
  let answeredOption: number | null = null;
  // Claude marks an already-answered single-select row with a trailing " ✔" when revisiting a tab.
  const options = rawUnboxed.map((o, i) => {
    if (!boxes[i] && /\s+✔$/.test(o)) {
      answeredOption = i;
      return o.replace(/\s+✔$/, "").trim();
    }
    return o;
  });
  const descriptions = [...rawDescriptions];
  const previews: (string | null)[] = options.map(() => null);
  const checked = boxes.map((b) => (b ? b[1] !== " " : null));
  const multi = boxes.some(Boolean);
  const find = (re: RegExp) => {
    const i = options.findIndex((o) => re.test(o));
    return i < 0 ? null : i;
  };
  const chat = find(/^chat about this$/i);
  const review = options.some((o) => /^submit answers$/i.test(o));

  // Build steps from Claude tab bar OR Codex/Antigravity "Question N/M" header.
  let steps: DialogStep[] = claudeSteps.map((s) => ({ ...s }));
  let activeStep: number | null = null;
  if (steps.length > 0) {
    if (review && hasSubmitTab) {
      activeStep = steps.length;
    } else if (meta?.activeTab != null && meta.activeTab >= 0 && meta.activeTab <= steps.length) {
      activeStep = meta.activeTab;
    }
  } else if (hints.stepFraction && hints.stepFraction.total > 0) {
    const { current, total } = hints.stepFraction;
    const pq = meta?.pendingQuestions;
    steps = Array.from({ length: total }, (_, i) => ({
      label: pq && pq.length === total && pq[i]?.header ? pq[i].header : `Question ${i + 1}`,
      done: false,
      active: i === current,
    }));
    activeStep = current >= 0 && current < total ? current : 0;
  }

  // Enrich with structured pending questions from the harness JSONL when available and matching.
  let question = rawQuestion;
  let header: string | null = null;
  let matchedStructured: StructuredQuestion | null = null;
  const pendingQuestions = meta?.pendingQuestions ?? null;

  const isObviouslyPermission =
    !chat &&
    !multi &&
    !review &&
    !steps.length &&
    !hints.codexHint &&
    !hints.agyHint &&
    (/\b(do you want|allow|approve|permission|proceed|trust)\b/i.test(question) ||
      options.some((o) => /^(yes|no|allow|deny)\b/i.test(o)));

  const match = isObviouslyPermission
    ? null
    : matchPendingQuestion(question, options, pendingQuestions, activeStep, review);

  if (match) {
    matchedStructured = match.matched;
    question = matchedStructured.question;
    header = matchedStructured.header;
    if (steps.length === 0 && pendingQuestions && pendingQuestions.length > 1) {
      steps = pendingQuestions.map((q, idx) => ({ label: q.header, done: false, active: idx === match.index }));
    }
    if (activeStep == null && steps.length > 0 && match.index < steps.length) {
      activeStep = match.index;
    }
    for (let k = 0; k < matchedStructured.options.length && k < options.length; k++) {
      const so = matchedStructured.options[k];
      // Only enrich by position when the screen row matches (or is a truncated prefix of) the structured label.
      if (!optionMatchesLabel(options[k], so.label)) continue;
      options[k] = so.label;
      if (so.description) descriptions[k] = so.description;
      if (so.preview) previews[k] = so.preview;
    }
  }

  if (activeStep != null) {
    steps = steps.map((s, idx) => ({ ...s, active: idx === activeStep }));
    if (!header && activeStep >= 0 && activeStep < steps.length) header = steps[activeStep].label;
  }

  // Identify free-text row and any text already typed into it.
  let freeText: number | null = null;
  let freeTextMode: FreeTextMode | null = null;
  let freeTextValue: string | null = null;

  const claudeSlot = find(CLAUDE_PLACEHOLDER);
  const agySlot = find(AGY_PLACEHOLDER);
  const codexSlot = hints.codexHint ? find(CODEX_PLACEHOLDER) : null;

  if (claudeSlot != null) {
    freeText = claudeSlot;
    freeTextMode = "claude_inline";
  } else if (agySlot != null) {
    freeText = agySlot;
    freeTextMode = "agy_write_in";
    freeTextValue = hints.agyAnswerValue;
  } else if (codexSlot != null) {
    freeText = codexSlot;
    freeTextMode = "codex_notes";
    freeTextValue = hints.codexNotesValue;
  } else if (matchedStructured && options.length > matchedStructured.options.length) {
    // Structured JSONL knows exact fixed option count: the extra row before "Chat about this" is ALWAYS the free-text row,
    // even after the user typed custom text that replaced Claude's "Type something." placeholder!
    const slot = matchedStructured.options.length;
    if (slot !== chat && slot < options.length) {
      freeText = slot;
      freeTextMode = hints.codexHint ? "codex_notes" : hints.agyHint ? "agy_write_in" : "claude_inline";
      const val = options[slot].trim();
      if (val && !CLAUDE_PLACEHOLDER.test(val) && !AGY_PLACEHOLDER.test(val) && !CODEX_PLACEHOLDER.test(val)) {
        freeTextValue = val;
      }
    }
  } else if (hints.claudeVimHint && selectedSubmitRow && multi && !hints.codexHint && !hints.agyHint) {
    // Claude keeps the Vim hint on the Next/Submit row; its free-text row is the last checkbox, just above it.
    const lastBox = checked.reduce((at: number, v, i) => (v != null ? i : at), -1);
    if (lastBox >= 0 && lastBox !== chat) {
      freeText = lastBox;
      freeTextMode = "claude_inline";
      const val = options[lastBox].trim();
      if (val && !CLAUDE_PLACEHOLDER.test(val)) freeTextValue = val;
    }
  } else if (hints.claudeVimHint && !selectedSubmitRow && selected >= 0 && selected < options.length && selected !== chat) {
    // Pure screen fallback: Claude shows "ctrl+g to edit in Vim" only when the cursor is on the inline free-text row.
    freeText = selected;
    freeTextMode = "claude_inline";
    const val = options[selected].trim();
    if (val && !CLAUDE_PLACEHOLDER.test(val)) freeTextValue = val;
  } else if (!review) {
    const lastOwn = (chat ?? options.length) - 1;
    if (lastOwn >= 0 && /^other$/i.test(options[lastOwn])) {
      freeText = lastOwn;
      freeTextMode = "generic";
    } else if (
      chat != null &&
      lastOwn >= 0 &&
      (answeredOption === lastOwn || (descriptions[lastOwn] == null && descriptions.slice(0, lastOwn).some(Boolean)))
    ) {
      // Pure screen fallback when the user typed a custom answer into Claude's "Type something." row and moved focus away.
      freeText = lastOwn;
      freeTextMode = "claude_inline";
      freeTextValue = options[lastOwn].trim() || null;
    }
  }

  const editingFreeText = Boolean(
    (hints.claudeVimHint && !selectedSubmitRow) ||
      hints.codexNotesOpen ||
      hints.agyWriteInOpen ||
      (freeText != null && freeTextMode === "claude_inline" && !selectedSubmitRow && selected === freeText),
  );

  const reviewRecap = review ? parseReviewRecap(question) : { summary: [], warning: null };
  const asks =
    /\b(do you want|allow|approve|permission|proceed|trust)\b/i.test(question) ||
    options.some((o) => /^(yes|no|allow|deny)\b/i.test(o));
  const kind: DialogChoice["kind"] =
    freeText != null || chat != null || multi || review || steps.length > 0 || matchedStructured != null
      ? "question"
      : asks
        ? "permission"
        : "other";

  const multiToggleKey: "Enter" | "Space" = hints.agySpaceToggle || hints.agyHint ? "Space" : "Enter";
  const harness =
    meta?.harness ?? (hints.codexHint ? "codex" : hints.agyHint ? "agy" : claudeSteps.length || chat != null || hints.claudeVimHint ? "claude" : null);

  return {
    question,
    header,
    options,
    descriptions,
    previews,
    numbers,
    selected,
    selectedSubmitRow,
    answeredOption,
    freeText,
    freeTextValue,
    freeTextMode,
    editingFreeText,
    chat,
    checked,
    multi,
    multiToggleKey,
    submitLabel,
    review,
    reviewSummary: reviewRecap.summary,
    reviewWarning: reviewRecap.warning,
    steps,
    hasSubmitTab,
    activeStep,
    harness,
    kind,
  };
}

/** Cursor stop index of an option row (accounts for Claude multi-select's unnumbered Submit/Next row). */
function submitRowInsertAfter(choice: DialogChoice): number | null {
  if (!choice.multi || !choice.submitLabel) return null;
  if (choice.freeText != null) return choice.freeText;
  let lastBox = -1;
  for (let i = 0; i < choice.checked.length; i++) if (choice.checked[i] != null) lastBox = i;
  return lastBox >= 0 ? lastBox : choice.options.length - 1;
}

function cursorStopOf(choice: DialogChoice, optionIndex: number): number {
  const after = submitRowInsertAfter(choice);
  if (after != null && optionIndex > after) return optionIndex + 1;
  return optionIndex;
}

function currentCursorStop(choice: DialogChoice): number {
  const after = submitRowInsertAfter(choice);
  if (choice.selectedSubmitRow && after != null) return after + 1;
  return cursorStopOf(choice, choice.selected);
}

function arrowMoves(fromStop: number, toStop: number): string[] {
  const delta = toStop - fromStop;
  return Array.from({ length: Math.abs(delta) }, () => (delta > 0 ? "Down" : "Up"));
}

function leaveFreeTextPrefix(choice: DialogChoice, forTabSwitch = false): DialogInputStep[] {
  if (!choice.editingFreeText) return [];
  if (choice.freeTextMode === "codex_notes") return ["Tab", { pauseMs: 80 }];
  if (choice.freeTextMode === "agy_write_in") return ["Escape", { pauseMs: 80 }];
  // In Claude Code, Up moves off the inline text box so Left/Right switches tabs instead of moving the text caret.
  if (forTabSwitch && choice.freeTextMode === "claude_inline") {
    return [choice.selected > 0 ? "Up" : "Down", { pauseMs: 60 }];
  }
  return [];
}

/** A question counts as open when herdr says blocked, or the last read showed one and herdr's status lags it. */
export function dialogShown(status: string | null | undefined, dialogText: string | null | undefined, closed = false): boolean {
  if (closed) return false;
  return status === "blocked" || !!dialogText;
}

/** Where a composer submit goes: into the open dialog, refused (one is up but can't take text), or out as a prompt. */
export function composerRoute(choice: DialogChoice | null, dialogUp = false): "answer" | "refuse" | "prompt" {
  if (!choice) return dialogUp ? "refuse" : "prompt";
  return !choice.review && (choice.freeText != null || choice.chat != null) ? "answer" : "refuse";
}

/**
 * Plan the exact harness-safe input sequence for a semantic dialog action
 * against the live parsed dialog state. Returns null when the action isn't valid.
 */
export function planDialogAction(choice: DialogChoice, action: DialogAction): DialogInputStep[] | null {
  switch (action.type) {
    case "pick": {
      const i = action.index;
      if (!Number.isInteger(i) || i < 0 || i >= choice.options.length) return null;
      // An approve/deny prompt has no text field: its digit picks the row even if the highlight was misread.
      if (choice.kind === "permission" && !choice.editingFreeText && choice.freeText == null && choice.numbers[i] != null) {
        return [String(choice.numbers[i])];
      }
      const prefix = leaveFreeTextPrefix(choice, false);
      const fromStop = currentCursorStop(choice);
      const toStop = cursorStopOf(choice, i);
      const moves = arrowMoves(fromStop, toStop);
      const commitKey = choice.multi && choice.multiToggleKey === "Space" ? "Space" : "Enter";
      // Clicking an already-focused single-select free-text row commits its text with Enter.
      if (i === choice.freeText && choice.freeTextMode === "claude_inline") {
        if (!choice.freeTextValue) return null;
        return [...moves, ...(moves.length ? [{ pauseMs: 40 }] : []), "Enter"];
      }
      const needPause = prefix.length > 0 || (moves.length > 0 && choice.editingFreeText);
      return [...prefix, ...moves, ...(needPause ? [{ pauseMs: 40 }] : []), commitKey];
    }

    case "custom": {
      const line = action.text.replace(/\s*\n\s*/g, " ").trim();
      if (!line || choice.freeText == null) return null;
      const fromStop = currentCursorStop(choice);
      const toStop = cursorStopOf(choice, choice.freeText);
      const moves = arrowMoves(fromStop, toStop);

      if (choice.freeTextMode === "codex_notes") {
        if (choice.editingFreeText) {
          return ["C-e", "C-u", { pauseMs: 40 }, { text: line }, { pauseMs: 50 }, "Enter"];
        }
        return [...moves, ...(moves.length ? [{ pauseMs: 50 }] : []), "Tab", { pauseMs: 120 }, { text: line }, { pauseMs: 50 }, "Enter"];
      }

      if (choice.freeTextMode === "agy_write_in") {
        if (choice.editingFreeText) {
          return ["C-e", "C-u", { pauseMs: 40 }, { text: line }, { pauseMs: 50 }, "Enter"];
        }
        return [...moves, ...(moves.length ? [{ pauseMs: 60 }] : []), "Enter", { pauseMs: 150 }, { text: line }, { pauseMs: 50 }, "Enter"];
      }

      // Claude inline "Type something." (and generic freeText):
      // Navigate via arrows, clear any prior text, type new text.
      // Single-select commits with Enter; multi-select auto-checks on typing (Enter would uncheck it!).
      const steps: DialogInputStep[] = [...moves];
      if (moves.length > 0) steps.push({ pauseMs: 60 });
      if (choice.freeTextValue || choice.editingFreeText) {
        steps.push("C-e", "C-u", { pauseMs: 40 });
      }
      steps.push({ text: line });
      if (!choice.multi) {
        steps.push({ pauseMs: 60 }, "Enter");
      }
      return steps;
    }

    case "step": {
      const maxStep = choice.hasSubmitTab ? choice.steps.length : choice.steps.length - 1;
      if (choice.activeStep == null || !Number.isInteger(action.index) || action.index < 0 || action.index > maxStep) {
        return null;
      }
      const delta = action.index - choice.activeStep;
      if (delta === 0) return [];
      // Never silently discard non-empty text in Codex notes or Antigravity write-in when switching tabs.
      if (choice.editingFreeText && choice.freeTextMode !== "claude_inline" && choice.freeTextValue) {
        if (choice.freeTextMode === "codex_notes" && choice.activeStep < choice.steps.length - 1) {
          // On a non-last Codex step, Enter commits the note and moves to activeStep + 1.
          const afterCommit = action.index - (choice.activeStep + 1);
          const adjust = Array.from({ length: Math.abs(afterCommit) }, () => (afterCommit > 0 ? "Right" : "Left"));
          return adjust.length ? ["Enter", { pauseMs: 80 }, ...adjust] : ["Enter"];
        }
        return null;
      }
      const prefix = leaveFreeTextPrefix(choice, true);
      const key = delta > 0 ? "Right" : "Left";
      return [...prefix, ...Array.from({ length: Math.abs(delta) }, () => key)];
    }

    case "advance": {
      const after = submitRowInsertAfter(choice);
      if (after != null) {
        const moves = arrowMoves(currentCursorStop(choice), after + 1);
        return [...moves, ...(moves.length ? [{ pauseMs: 40 }] : []), "Enter"];
      }
      if (choice.editingFreeText && choice.freeTextMode !== "claude_inline" && choice.freeTextValue) {
        return null;
      }
      if (choice.multi && choice.multiToggleKey === "Space") {
        const prefix = leaveFreeTextPrefix(choice, false);
        const isLast = choice.activeStep == null || choice.activeStep >= choice.steps.length - 1;
        return [...prefix, isLast ? "Enter" : "Right"];
      }
      return [...leaveFreeTextPrefix(choice, true), "Right"];
    }

    case "back": {
      if (!choice.review && (choice.activeStep != null ? choice.activeStep <= 0 : choice.steps.length <= 1)) {
        return null;
      }
      if (choice.editingFreeText && choice.freeTextMode !== "claude_inline" && choice.freeTextValue) {
        if (choice.freeTextMode === "codex_notes" && choice.activeStep != null && choice.activeStep < choice.steps.length - 1) {
          // Commit the note (advances to activeStep + 1), then move Left twice to reach activeStep - 1.
          return ["Enter", { pauseMs: 80 }, "Left", "Left"];
        }
        return null;
      }
      return [...leaveFreeTextPrefix(choice, true), "Left"];
    }

    case "submit_review": {
      const submitAt = choice.options.findIndex((o) => /^submit answers$/i.test(o));
      if (submitAt < 0) return null;
      const moves = arrowMoves(currentCursorStop(choice), cursorStopOf(choice, submitAt));
      return [...moves, "Enter"];
    }

    case "cancel": {
      const cancelAt = choice.options.findIndex((o) => /^cancel$/i.test(o));
      if (cancelAt >= 0) {
        const prefix = leaveFreeTextPrefix(choice, false);
        const moves = arrowMoves(currentCursorStop(choice), cursorStopOf(choice, cancelAt));
        return [...prefix, ...moves, ...(prefix.length ? [{ pauseMs: 40 }] : []), "Enter"];
      }
      return ["Escape"];
    }

    case "chat": {
      if (choice.chat == null) return null;
      const prefix = leaveFreeTextPrefix(choice, false);
      const moves = arrowMoves(currentCursorStop(choice), cursorStopOf(choice, choice.chat));
      const needPause = prefix.length > 0 || (moves.length > 0 && choice.editingFreeText);
      return [...prefix, ...moves, ...(needPause ? [{ pauseMs: 40 }] : []), "Enter"];
    }
  }
}
