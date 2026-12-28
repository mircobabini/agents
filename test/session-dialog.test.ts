// Blocked-dialog option parsing for the session view's answer buttons.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("../scripts/test-ts-loader.mjs", import.meta.url);
const { parseDialogOptions, planDialogAction, normDialogQuestion } = await import("../lib/sessions/dialog" + ".ts");
const { activeTabFromAnsi, hasVisibleDialog } = await import("../lib/sessions/live-status" + ".js");

test("finds the highlighted option among its siblings", () => {
  const dialog = "Quick safety check: trust this folder?\n\n ❯ No, exit\n   Yes, I trust this folder\n Enter to confirm · Esc to cancel";
  const c = parseDialogOptions(dialog)!;
  assert.deepEqual(c.options, ["No, exit", "Yes, I trust this folder"]);
  assert.equal(c.selected, 0);
  assert.equal(c.question, "Quick safety check: trust this folder?");
  assert.deepEqual(c.numbers, [null, null]);
});

test("strips numbering and handles a highlight below the first option", () => {
  const dialog = "Allow this command?\n   1. Yes\n ❯ 2. Yes, and don't ask again\n   3. No, tell the agent what to do";
  const c = parseDialogOptions(dialog)!;
  assert.deepEqual(c.options, ["Yes", "Yes, and don't ask again", "No, tell the agent what to do"]);
  assert.equal(c.selected, 1);
  assert.deepEqual(c.numbers, [1, 2, 3]);
  assert.equal(c.freeText, null);
});

test("Claude's question dialog: question, descriptions, free text, and chat", () => {
  const dialog = [
    "☐ Color",
    "Which color do you like?",
    "❯ 1. Red",
    "     A bold, warm red.",
    "  2. Green",
    "     A natural, fresh green.",
    "  3. Type something.",
    "  4. Chat about this",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n");
  const c = parseDialogOptions(dialog)!;
  assert.equal(c.question, "Which color do you like?");
  assert.deepEqual(c.steps, [{ label: "Color", done: false, active: false }]);
  assert.equal(c.kind, "question");
  assert.deepEqual(c.options, ["Red", "Green", "Type something.", "Chat about this"]);
  assert.deepEqual(c.descriptions, ["A bold, warm red.", "A natural, fresh green.", null, null]);
  assert.deepEqual(c.numbers, [1, 2, 3, 4]);
  assert.equal(c.selected, 0);
  assert.equal(c.freeText, 2);
  assert.equal(c.chat, 3);
});

test("no choice list means no buttons", () => {
  assert.equal(parseDialogOptions("Press Enter to continue"), null);
  assert.equal(parseDialogOptions(null), null);
});

test("multi-select: checkboxes, the Submit row, and the tab bar (real Claude Code screen)", () => {
  const dialog = "←  ☒ Toppings  ☐ Size  ✔ Submit  →\n\nPick toppings\n\n❯ 1. [ ] Cheese\n         Classic melted mozzarella\n  2. [✔] Olives\n         Sliced black or green olives\n  3. [ ] Peppers\n         Bell peppers, sliced thin\n  4. [ ] Type something\n     Submit\n  5. Chat about this\n\nEnter to select · ↑/↓ to navigate · Esc to cancel";
  const c = parseDialogOptions(dialog)!;
  assert.equal(c.question, "Pick toppings");
  assert.deepEqual(c.options, ["Cheese", "Olives", "Peppers", "Type something", "Chat about this"]);
  assert.deepEqual(c.checked, [false, true, false, false, null]);
  assert.equal(c.descriptions[3], null);
  assert.equal(c.multi, true);
  assert.equal(c.submitLabel, "Submit");
  assert.equal(c.freeText, 3);
  assert.equal(c.chat, 4);
  assert.deepEqual(c.steps, [{ label: "Toppings", done: true, active: false }, { label: "Size", done: false, active: false }]);
  assert.equal(c.kind, "question");
});

test("review screen after the last question is a question, not a permission prompt", () => {
  const dialog = "←  ☒ Toppings  ✔ Submit  →\n\nReview your answers\n\n ● Pick toppings\n   → Olives\n\nReady to submit your answers?\n\n❯ 1. Submit answers\n  2. Cancel";
  const c = parseDialogOptions(dialog)!;
  assert.deepEqual(c.options, ["Submit answers", "Cancel"]);
  assert.equal(c.question, "Review your answers\n● Pick toppings\n→ Olives\nReady to submit your answers?");
  assert.equal(c.kind, "question");
  assert.equal(c.multi, false);
});

test("approve/deny prompts are permission prompts", () => {
  const c = parseDialogOptions("Do you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again\n  3. No, and tell the agent what to do differently (esc)")!;
  assert.equal(c.kind, "permission");
});

test("an agent's own Other option isn't mistaken for the free-text row", async () => {
  const options = (rows: string[]) => ["Which framework?", ...rows.map((r, i) => `${i === 0 ? "❯" : " "} ${i + 1}. ${r}`), "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n");
  const both = parseDialogOptions(options(["React", "Vue", "Other", "Type something.", "Chat about this"]))!;
  assert.equal(both.freeText, 3);
  const bareOther = parseDialogOptions(options(["React", "Other", "Chat about this"]))!;
  assert.equal(bareOther.freeText, 1);
  const midOther = parseDialogOptions(options(["React", "Other", "Vue", "Chat about this"]))!;
  assert.equal(midOther.freeText, null);
});

test("Claude inline free-text row with existing typed text never sends digits (Pat's bug)", () => {
  const dialog = [
    "←  ☐ Step 1  ☐ Events  ✔ Submit  →",
    "",
    "Which events should be included?",
    "",
    "  1. Option A",
    "     Desc A",
    "  2. Option B",
    "     Desc B",
    "  3. Option C",
    "     Desc C",
    "❯ 4. My custom event",
    "  5. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · ctrl+g to",
    "edit in Vim · Esc to cancel",
  ].join("\n");
  const pendingQuestions = [
    {
      header: "Events",
      question: "Which events should be included?",
      multiSelect: false,
      options: [
        { label: "Option A", description: "Desc A" },
        { label: "Option B", description: "Desc B" },
        { label: "Option C", description: "Desc C" },
      ],
    },
  ];

  for (const meta of [{ harness: "claude", pendingQuestions, activeTab: 1 }, { harness: "claude", activeTab: 1 }]) {
    const c = parseDialogOptions(dialog, meta)!;
    assert.equal(c.freeText, 3);
    assert.equal(c.freeTextValue, "My custom event");
    assert.equal(c.editingFreeText, true);
    assert.equal(c.activeStep, 1);
    assert.equal(c.steps[1].active, true);

    assert.deepEqual(planDialogAction(c, { type: "pick", index: 0 }), ["Up", "Up", "Up", { pauseMs: 40 }, "Enter"]);
    assert.deepEqual(planDialogAction(c, { type: "pick", index: 3 }), ["Enter"]);
    assert.deepEqual(planDialogAction(c, { type: "custom", text: "Updated event" }), [
      "C-e",
      "C-u",
      { pauseMs: 40 },
      { text: "Updated event" },
      { pauseMs: 60 },
      "Enter",
    ]);
    assert.deepEqual(planDialogAction(c, { type: "step", index: 0 }), ["Up", { pauseMs: 60 }, "Left"]);
    assert.deepEqual(planDialogAction(c, { type: "chat" }), ["Down", { pauseMs: 40 }, "Enter"]);
  }
});

test("Claude revisiting a tab with a committed custom answer detects freeTextValue and answeredOption", () => {
  const dialog = [
    "←  ☒ Color  ☐ Toppings  ✔ Submit  →",
    "",
    "Pick a color?",
    "",
    "❯ 1. Red",
    "     Warm",
    "  2. Blue",
    "     Cool",
    "  3. Purple ✔",
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n");
  const c = parseDialogOptions(dialog, { harness: "claude", activeTab: 0 })!;
  assert.equal(c.freeText, 2);
  assert.equal(c.freeTextValue, "Purple");
  assert.equal(c.answeredOption, 2);
  assert.equal(c.editingFreeText, false);
});

test("Claude multi-select custom text skips Enter (typing auto-checks) and accounts for Submit row", () => {
  const dialog = [
    "←  ☒ Color  ☐ Toppings  ✔ Submit  →",
    "",
    "Pick toppings?",
    "",
    "❯ 1. [ ] Cheese",
    "         Melty",
    "  2. [ ] Olives",
    "         Salty",
    "  3. [ ] Type something",
    "     Submit",
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n");
  const c = parseDialogOptions(dialog, { harness: "claude", activeTab: 1 })!;
  assert.equal(c.multi, true);
  assert.equal(c.freeText, 2);
  assert.equal(c.submitLabel, "Submit");
  assert.deepEqual(planDialogAction(c, { type: "custom", text: "Mushrooms" }), [
    "Down",
    "Down",
    { pauseMs: 60 },
    { text: "Mushrooms" },
  ]);
  assert.deepEqual(planDialogAction(c, { type: "advance" }), ["Down", "Down", "Down", { pauseMs: 40 }, "Enter"]);
  assert.deepEqual(planDialogAction(c, { type: "chat" }), ["Down", "Down", "Down", "Down", "Enter"]);
});

test("Claude review screen parses summary entries and warning", () => {
  const dialog = [
    "←  ☒ Color  ☐ Toppings  ✔ Submit  →",
    "",
    "Review your answers",
    "",
    "⚠ Some questions are unanswered",
    "",
    " ● Pick a color?",
    "   → Purple",
    "",
    "❯ 1. Submit answers",
    "  2. Cancel",
  ].join("\n");
  const c = parseDialogOptions(dialog, { harness: "claude" })!;
  assert.equal(c.review, true);
  assert.equal(c.activeStep, 2);
  assert.equal(c.reviewWarning, "Some questions are unanswered");
  assert.deepEqual(c.reviewSummary, [{ question: "Pick a color?", answer: "Purple" }]);
  assert.deepEqual(planDialogAction(c, { type: "submit_review" }), ["Enter"]);
  assert.deepEqual(planDialogAction(c, { type: "cancel" }), ["Down", "Enter"]);
  assert.deepEqual(planDialogAction(c, { type: "step", index: 0 }), ["Left", "Left"]);
});

test("activeTabFromAnsi detects Claude Code's highlighted tab including Submit", () => {
  const tab0 = "\x1b[0m\x1b[38;2;153;153;153m← \x1b[0m\x1b[38;2;0;0;0m\x1b[48;2;177;185;249m ☐ Color \x1b[0m ☐ Toppings  ✔ Submit  →";
  const tab1 = "\x1b[0m←  ☒ Color \x1b[48;2;177;185;249m ☐ Toppings \x1b[0m ✔ Submit  →";
  const tab2 = "\x1b[0m←  ☒ Color  ☒ Toppings \x1b[48;2;177;185;249m ✔ Submit \x1b[0m →";
  assert.equal(activeTabFromAnsi([tab0]), 0);
  assert.equal(activeTabFromAnsi([tab1]), 1);
  assert.equal(activeTabFromAnsi([tab2]), 2);
});

test("Codex request_user_input parses Question 1/2, inline descriptions, and Tab notes flow", () => {
  const dialog = [
    "  Question 1/2 (2 unanswered)",
    "  Which color do you prefer?",
    "",
    "  › 1. Blue (Recommended)  Use blue.",
    "    2. Green               Use green.",
    "    3. None of the above   Optionally, add details in notes",
    "                           (tab)",
    "",
    "  tab to add notes | enter to submit answer",
    "  ←/→ to navigate questions | esc to interrupt",
  ].join("\n");
  const pendingQuestions = [
    {
      id: "color",
      header: "Color",
      question: "Which color do you prefer?",
      multiSelect: false,
      options: [
        { label: "Blue (Recommended)", description: "Use blue." },
        { label: "Green", description: "Use green." },
      ],
    },
    {
      id: "size",
      header: "Size",
      question: "Which size do you prefer?",
      multiSelect: false,
      options: [{ label: "Small" }, { label: "Large" }],
    },
  ];
  const c = parseDialogOptions(dialog, { harness: "codex", pendingQuestions })!;
  assert.equal(c.kind, "question");
  assert.equal(c.question, "Which color do you prefer?");
  assert.deepEqual(c.options, ["Blue (Recommended)", "Green", "None of the above"]);
  assert.equal(c.descriptions[0], "Use blue.");
  assert.equal(c.descriptions[1], "Use green.");
  assert.equal(c.freeText, 2);
  assert.equal(c.freeTextMode, "codex_notes");
  assert.equal(c.activeStep, 0);
  assert.deepEqual(c.steps.map((s: { label: string }) => s.label), ["Color", "Size"]);
  assert.deepEqual(planDialogAction(c, { type: "custom", text: "Purple" }), [
    "Down",
    "Down",
    { pauseMs: 50 },
    "Tab",
    { pauseMs: 120 },
    { text: "Purple" },
    { pauseMs: 50 },
    "Enter",
  ]);
  assert.deepEqual(planDialogAction(c, { type: "step", index: 1 }), ["Right"]);

  const notesOpen = [
    "  Question 1/2 (1 unanswered)",
    "  Which color do you prefer?",
    "",
    "    1. Blue (Recommended)  Use blue.",
    "    2. Green               Use green.",
    "  › 3. None of the above   Optionally, add details in notes",
    "                           (tab)",
    "",
    "  › Purple",
    "",
    "  tab or esc to clear notes | enter to submit answer",
    "  ←/→ to navigate questions",
  ].join("\n");
  const c2 = parseDialogOptions(notesOpen, { harness: "codex", pendingQuestions })!;
  assert.equal(c2.editingFreeText, true);
  assert.equal(c2.freeTextValue, "Purple");
  assert.deepEqual(planDialogAction(c2, { type: "pick", index: 0 }), ["Tab", { pauseMs: 80 }, "Up", "Up", { pauseMs: 40 }, "Enter"]);
});

test("Antigravity ask_question parses Question 1/2, Write-in, and multi-select Space toggle", () => {
  const single = [
    "Question 1/2: Pick a color?",
    "",
    "> 1. Red",
    "  2. Blue",
    "  3. Write-in...",
    "",
    "  ↑/↓ Navigate · → Next · enter Select · esc Skip",
  ].join("\n");
  const c1 = parseDialogOptions(single, { harness: "agy" })!;
  assert.equal(c1.question, "Pick a color?");
  assert.equal(c1.freeText, 2);
  assert.equal(c1.freeTextMode, "agy_write_in");
  assert.equal(c1.activeStep, 0);
  assert.equal(c1.steps.length, 2);
  assert.deepEqual(planDialogAction(c1, { type: "custom", text: "Purple" }), [
    "Down",
    "Down",
    { pauseMs: 60 },
    "Enter",
    { pauseMs: 150 },
    { text: "Purple" },
    { pauseMs: 50 },
    "Enter",
  ]);

  const writeInOpen = [
    "Question 1/2: Pick a color?",
    "",
    "  1. Red",
    "  2. Blue",
    "> 3. Write-in...",
    "",
    "  Your answer: Teal",
    "",
    "  enter Submit · esc Back",
  ].join("\n");
  const cOpen = parseDialogOptions(writeInOpen, { harness: "agy" })!;
  assert.equal(cOpen.editingFreeText, true);
  assert.equal(cOpen.freeTextValue, "Teal");
  assert.deepEqual(planDialogAction(cOpen, { type: "pick", index: 0 }), ["Escape", { pauseMs: 80 }, "Up", "Up", { pauseMs: 40 }, "Enter"]);

  const multi = [
    "Question 2/2: Pick toppings?",
    "",
    "> 1. [ ] Cheese",
    "  2. [ ] Olives",
    "  3. Write-in...",
    "",
    "  ↑/↓ Navigate · ← Back · space Toggle · enter Submit All ·",
  ].join("\n");
  const c2 = parseDialogOptions(multi, { harness: "agy" })!;
  assert.equal(c2.multi, true);
  assert.equal(c2.multiToggleKey, "Space");
  assert.equal(c2.activeStep, 1);
  assert.deepEqual(planDialogAction(c2, { type: "pick", index: 1 }), ["Down", "Space"]);
  assert.deepEqual(planDialogAction(c2, { type: "advance" }), ["Enter"]);
  assert.equal(hasVisibleDialog(multi.split("\n"), null), true);
  assert.equal(hasVisibleDialog(multi.split("\n"), multi.split("\n").length - 1), false);
});

test("matchPendingQuestion never cross-matches different questions that share Yes/No options", () => {
  const dialog = [
    "←  ☐ Backup  ☐ Deploy  ✔ Submit  →",
    "",
    "Should we deploy to staging now?",
    "",
    "❯ 1. Yes",
    "  2. No",
    "  3. Type something.",
    "  4. Chat about this",
    "",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n");
  const pendingQuestions = [
    {
      header: "Backup",
      question: "Should we back up the database first?",
      multiSelect: false,
      options: [{ label: "Yes", description: "Run backup" }, { label: "No", description: "Skip backup" }],
    },
    {
      header: "Deploy",
      question: "Should we deploy to staging now?",
      multiSelect: false,
      options: [{ label: "Yes", description: "Push to staging" }, { label: "No", description: "Hold" }],
    },
  ];
  // Even without ANSI activeTab, Q2 on screen must match Q2 (not Q1!).
  const c = parseDialogOptions(dialog, { harness: "claude", pendingQuestions, activeTab: null })!;
  assert.equal(c.question, "Should we deploy to staging now?");
  assert.equal(c.header, "Deploy");
  assert.equal(c.activeStep, 1);
  assert.equal(c.descriptions[0], "Push to staging");

  // And if a completely unrelated question shares Yes/No, it must NOT overwrite the screen question.
  const unrelated = dialog.replace("Should we deploy to staging now?", "Enable dark mode?");
  const c2 = parseDialogOptions(unrelated, { harness: "claude", pendingQuestions, activeTab: null })!;
  assert.equal(c2.question, "Enable dark mode?");
  assert.equal(c2.descriptions[0], null);
});

test("structured enrichment only overwrites option labels when they match (or are truncated prefixes)", () => {
  const dialog = [
    "Pick a strategy?",
    "❯ 1. Incremental…",
    "  2. Something Else",
    "  3. Type something.",
    "  4. Chat about this",
  ].join("\n");
  const pendingQuestions = [
    {
      header: "Strategy",
      question: "Pick a strategy?",
      multiSelect: false,
      options: [
        { label: "Incremental rollout", description: "Gradual", preview: "step 1" },
        { label: "Big bang cutover", description: "All at once" },
      ],
    },
  ];
  const c = parseDialogOptions(dialog, { harness: "claude", pendingQuestions })!;
  assert.equal(c.options[0], "Incremental rollout");
  assert.equal(c.descriptions[0], "Gradual");
  assert.equal(c.previews[0], "step 1");
  // Mismatched row 2 must NOT be overwritten with "Big bang cutover".
  assert.equal(c.options[1], "Something Else");
  assert.equal(c.descriptions[1], null);
});

test("switching tabs never silently discards open Codex notes or Antigravity write-in text", () => {
  const codexQ1WithNote = [
    "  Question 1/2 (1 unanswered)",
    "  Which color?",
    "    1. Blue   Use blue.",
    "    2. Green  Use green.",
    "  › 3. None of the above  Optionally, add details in notes (tab)",
    "",
    "  › Purple",
    "",
    "  tab or esc to clear notes | enter to submit answer",
    "  ←/→ to navigate questions",
  ].join("\n");
  const c1 = parseDialogOptions(codexQ1WithNote, { harness: "codex" })!;
  // On non-last Codex step, moving to step 1 commits the note with Enter (no Tab discard!).
  assert.deepEqual(planDialogAction(c1, { type: "step", index: 1 }), ["Enter"]);

  // On the last Codex step, Enter would submit all and Tab would discard — refuse silent discard.
  const codexQ2WithNote = codexQ1WithNote.replace("Question 1/2", "Question 2/2");
  const c2 = parseDialogOptions(codexQ2WithNote, { harness: "codex" })!;
  assert.equal(planDialogAction(c2, { type: "step", index: 0 }), null);
  assert.equal(planDialogAction(c2, { type: "back" }), null);

  // Antigravity write-in with typed text refuses silent Escape discard on tab switch.
  const agyOpen = [
    "Question 1/2: Pick a color?",
    "  1. Red",
    "  2. Blue",
    "> 3. Write-in...",
    "  Your answer: Teal",
    "  enter Submit · esc Back",
  ].join("\n");
  const ca = parseDialogOptions(agyOpen, { harness: "agy" })!;
  assert.equal(planDialogAction(ca, { type: "step", index: 1 }), null);
});

test("normDialogQuestion strips inline markdown so rendered screen text matches JSONL questions", () => {
  assert.equal(normDialogQuestion("Deploy **staging** with `v2`?"), normDialogQuestion("Deploy staging with v2?"));
  const dialog = [
    "Deploy staging with v2?",
    "❯ 1. Yes",
    "  2. No",
    "  3. Type something.",
    "  4. Chat about this",
  ].join("\n");
  const pendingQuestions = [
    {
      header: "Deploy",
      question: "Deploy **staging** with `v2`?",
      multiSelect: false,
      options: [{ label: "Yes", description: "Ship it" }, { label: "No", description: "Hold" }],
    },
  ];
  const c = parseDialogOptions(dialog, { harness: "claude", pendingQuestions })!;
  assert.equal(c.question, "Deploy **staging** with `v2`?");
  assert.equal(c.descriptions[0], "Ship it");
});
