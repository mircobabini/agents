// Regression: a 4-question AskUserQuestion whose multi-select Q1 had focus in its inline "Type something" field
// (reported 2026-12-07). Taps typed digits into the field and a composer send steered "[From …]" text into it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as ServiceModule from "../lib/sessions/service";

const tmp = mkdtempSync(join(tmpdir(), "question-regression-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.FAKE_HERDR_BY_SOCKET = "1";
const sock = join(tmp, "herdr.sock");
process.env.HERDR_SOCKET = sock;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { parseDialogOptions, planDialogAction, composerRoute, dialogShown, normDialogQuestion } = await import("../lib/sessions/dialog" + ".ts");
const { hasVisibleDialog } = await import("../lib/sessions/live-status" + ".js");
const herdr = await import("../lib/sessions/herdr" + ".js");
const { performSessionDialogAction, flushPendingPrompt, resetPendingPromptRefusals, PENDING_PROMPT_MAX_REFUSALS }: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const { getDb, createThread } = await import("../lib/db" + ".ts");

after(() => rmSync(tmp, { recursive: true, force: true }));

const TYPED = "Sam Rivera11k3.1 sorry1115145";
const QUESTION = "Which Sam should get access to the shared drive and the staging site? Pick everyone who needs it.";

// Q1 of 4 with focus in the inline field: typing auto-checked it, and every tap or send landed in it as text.
const Q1_SCREEN = [
  "←  ☐ Sam  ☐ Role  ☐ Expiry  ☐ Notify  ✔ Submit  →",
  "",
  "Which Sam should get access to the shared drive and the staging site? Pick",
  "everyone who needs it.",
  "",
  "  1. [ ] Sam Rivera",
  "         Engineering, joined in March",
  "  2. [ ] Sam Okafor",
  "         Support lead",
  "  3. [ ] Sam Lindqvist",
  "         Design contractor",
  `❯ 4. [✔] ${TYPED}`,
  "     Next",
  "  5. Chat about this",
  "",
  "Enter to select · ↑/↓ to navigate · ctrl+g to edit in Vim · Esc to cancel",
].join("\n");

const PENDING = [
  { header: "Sam", question: QUESTION, multiSelect: true, options: [{ label: "Sam Rivera", description: "Engineering, joined in March" }, { label: "Sam Okafor", description: "Support lead" }, { label: "Sam Lindqvist", description: "Design contractor" }] },
  { header: "Role", question: "Which role should they get?", multiSelect: false, options: [{ label: "Editor" }, { label: "Viewer" }] },
  { header: "Expiry", question: "When should access expire?", multiSelect: false, options: [{ label: "Never" }, { label: "In 30 days" }] },
  { header: "Notify", question: "Should I tell them?", multiSelect: false, options: [{ label: "Yes" }, { label: "No" }] },
];

const METAS = [
  { harness: "claude", activeTab: 0, pendingQuestions: PENDING },
  { harness: "claude", activeTab: 0 },
];

// Claude Code's AskUserQuestion keys options by digit: any bare digit here would type into the focused field.
const isDigitKey = (s: unknown) => typeof s === "string" && /^\d$/.test(s);

test("the 4-question dialog with a multi-select Q1 parses (tabs, freeText, chat, Next) despite the wrapped question", () => {
  for (const meta of METAS) {
    const c = parseDialogOptions(Q1_SCREEN, meta)!;
    assert.ok(c, "parsed");
    assert.deepEqual(c.steps.map((s: { label: string }) => s.label), ["Sam", "Role", "Expiry", "Notify"]);
    assert.equal(c.hasSubmitTab, true);
    assert.equal(c.activeStep, 0);
    assert.equal(c.multi, true);
    assert.equal(c.submitLabel, "Next");
    assert.deepEqual(c.options.slice(0, 3), ["Sam Rivera", "Sam Okafor", "Sam Lindqvist"]);
    assert.equal(c.freeText, 3);
    assert.equal(c.freeTextMode, "claude_inline");
    assert.equal(c.freeTextValue, TYPED);
    assert.equal(c.editingFreeText, true);
    assert.equal(c.chat, 4);
    assert.equal(c.kind, "question");
    assert.equal(normDialogQuestion(c.question), normDialogQuestion(QUESTION));
    assert.equal(composerRoute(c), "answer");
  }
});

test("from inside the inline field, taps and Chat about this leave it by arrows and never send digits", () => {
  for (const meta of METAS) {
    const c = parseDialogOptions(Q1_SCREEN, meta)!;
    const plans = {
      pick0: planDialogAction(c, { type: "pick", index: 0 }),
      pick1: planDialogAction(c, { type: "pick", index: 1 }),
      pick2: planDialogAction(c, { type: "pick", index: 2 }),
      chat: planDialogAction(c, { type: "chat" }),
      advance: planDialogAction(c, { type: "advance" }),
      custom: planDialogAction(c, { type: "custom", text: "Sam Rivera" }),
      step: planDialogAction(c, { type: "step", index: 1 }),
    };
    for (const [name, steps] of Object.entries(plans)) {
      assert.ok(steps, `${name} is available`);
      assert.equal(steps!.some(isDigitKey), false, `${name} sends no digit keys: ${JSON.stringify(steps)}`);
    }
    // Option rows sit above the field; Next (unnumbered) and Chat about this below it.
    assert.deepEqual(plans.pick0, ["Up", "Up", "Up", { pauseMs: 40 }, "Enter"]);
    assert.deepEqual(plans.pick2, ["Up", { pauseMs: 40 }, "Enter"]);
    assert.deepEqual(plans.chat, ["Down", "Down", { pauseMs: 40 }, "Enter"]);
    assert.deepEqual(plans.advance, ["Down", { pauseMs: 40 }, "Enter"]);
    // Replaces the junk in the field; no Enter, which would uncheck a multi-select row.
    assert.deepEqual(plans.custom, ["C-e", "C-u", { pauseMs: 40 }, { text: "Sam Rivera" }]);
  }
});

const session = {
  thread_id: "t1", pane_id: "w1:p1", tab_id: "w1:t1", herdr_workspace_id: "w1", harness: "claude", model: null, cwd: "/tmp",
  workspace_id: null, agent_id: null, created_at: "2026-12-07 00:00:00", closed_at: null, pending_prompt: null, transcript_source: null,
  transcript_path: null, last_status: "blocked", terminal_id: "term_1", client_id: null, native_session_id: null, skip_permissions: 1,
  continued_in: null, herdr_server: null,
} as ServiceModule.AgentSession;

function deps(onSteps: (steps: unknown[]) => void): ServiceModule.DialogActionDeps {
  const screen = { status: "blocked", harness: "claude", dialog_text: Q1_SCREEN, dialog_active_tab: 0, dialog_questions: PENDING };
  return {
    openSession: () => session,
    boundPane: async () => ({ pane_id: "w1:p1", terminal_id: "term_1" }),
    actOnDialog: (async (_p: string, plan: (s: Record<string, unknown>) => Promise<{ steps: unknown[]; meta?: unknown } | null> | { steps: unknown[]; meta?: unknown } | null) => {
      const planned = await plan(screen);
      if (!planned) return { sent: false, screen };
      onSteps(planned.steps);
      return { sent: true, screen, meta: planned.meta };
    }) as ServiceModule.DialogActionDeps["actOnDialog"],
    readPane: (async () => ({ status: "idle", dialog_text: null })) as ServiceModule.DialogActionDeps["readPane"],
    promptSession: (async () => { throw new Error("a dialog answer must not go through the prompt path"); }) as ServiceModule.DialogActionDeps["promptSession"],
    publishInboxChange: () => {},
    sleep: async () => {},
  };
}

test("a composer answer to the open question types only the answer: no sender tag, no digits", async () => {
  const sent: unknown[][] = [];
  const res = await performSessionDialogAction("t1", { action: "custom", text: "Sam Rivera", question: QUESTION, step: 0 }, 1, deps((s) => sent.push(s)));
  assert.equal(res.via, "free_text");
  assert.equal(sent.length, 1);
  const typed = sent[0].filter((s): s is { text: string } => typeof s === "object" && s !== null && "text" in s).map((s) => s.text);
  assert.deepEqual(typed, ["Sam Rivera"]);
  assert.equal(typed.some((t) => t.includes("[From")), false);
  assert.equal(sent[0].some(isDigitKey), false);

  const picks: unknown[][] = [];
  await performSessionDialogAction("t1", { action: "pick", index: 0, question: QUESTION, step: 0 }, 1, deps((s) => picks.push(s)));
  await performSessionDialogAction("t1", { action: "chat", question: QUESTION, step: 0 }, 1, deps((s) => picks.push(s)));
  assert.equal(picks.flat().some(isDigitKey), false);
});

test("the client treats a dialog on screen as open even when the list status lags it, and refuses unanswerable sends", () => {
  assert.equal(dialogShown("blocked", null), true);
  assert.equal(dialogShown("idle", Q1_SCREEN), true, "herdr says idle while the question was on screen");
  assert.equal(dialogShown("done", Q1_SCREEN), true);
  assert.equal(dialogShown("working", Q1_SCREEN), true, "the server promotes a visible question to blocked even under working");
  assert.equal(dialogShown("blocked", Q1_SCREEN, true), false, "a closed session has no dialog");
  assert.equal(dialogShown("idle", null), false);

  const review = parseDialogOptions("←  ☒ Sam  ☒ Role  ☒ Expiry  ☒ Notify  ✔ Submit  →\n\nReview your answers\n\n● Which role?\n  → Editor\n\nReady to submit your answers?\n\n❯ 1. Submit answers\n  2. Cancel\n\nEnter to select · ↑/↓ to navigate · Esc to cancel")!;
  assert.equal(review.review, true);
  assert.equal(composerRoute(review), "refuse");
  const permission = parseDialogOptions("Do you want to proceed?\n❯ 1. Yes\n  2. No\n\nEsc to cancel")!;
  assert.equal(composerRoute(permission), "refuse");
  assert.equal(composerRoute(null), "prompt");
  assert.equal(composerRoute(null, true), "refuse", "a dialog is up but couldn't be parsed");
});

type Pane = Record<string, unknown>;
let seq = 0;
function setup(over: Pane, screen: string): string {
  const id = `w1:p${++seq}`;
  const pane = { pane_id: id, workspace_id: "w1", tab_id: `w1:t${seq}`, agent: "claude", agent_status: "idle", cwd: tmp, terminal_id: `term_${seq}`, revision: 1, ...over };
  writeFileSync(`${sock}.json`, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs: [{ tab_id: pane.tab_id, label: "x", workspace_id: "w1" }], panes: [pane], screens: { [id]: screen } }));
  writeFileSync(`${sock}.log`, "");
  return id;
}
const typedCalls = () => readFileSync(`${sock}.log`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[])
  .filter((c) => (c[0] === "agent" && c[1] === "prompt") || (c[0] === "pane" && ["run", "send-text", "send-keys"].includes(c[1])));

for (const agentStatus of ["idle", "done", "working", "unknown"]) {
  test(`server: a prompt/steer never types into a pane showing a question (herdr status ${agentStatus})`, async () => {
    const screen = `${"● Earlier reply\n".repeat(5)}\n${Q1_SCREEN}\n`;
    assert.equal(hasVisibleDialog(screen.split("\n")), true);
    const id = setup({ agent_status: agentStatus }, screen);
    await assert.rejects(
      () => herdr.promptPane(id, `[From Alex Parker] Sam Rivera`, "c1"),
      (err: { status?: number; code?: string; message?: string }) => err.status === 409 && err.code === "agent_blocked" && /question/i.test(err.message ?? ""),
    );
    assert.deepEqual(typedCalls(), [], "nothing was pasted or typed");
  });
}

test("server: with no dialog on screen the prompt still goes through", async () => {
  const id = setup({ agent_status: "working" }, "● Working on it\n\n────────\n❯ \n────────\n  ⏵⏵ accept edits on\n");
  assert.deepEqual(await herdr.promptPane(id, "keep going", "c2"), { ok: true });
  assert.equal(typedCalls().filter((c) => c[0] === "agent" && c[1] === "prompt").length, 1);
});

const IDLE_WITH_QUOTED_FOOTER = [
  "● The dialog footer reads:",
  "  Enter to select · ↑/↓ to navigate · Esc to cancel",
  "",
  "────────────────────────",
  "❯ ",
  "────────────────────────",
  "  ⏵⏵ accept edits on (shift+tab to cycle)",
].join("\n");

test("server: agent output above the composer quoting a dialog footer doesn't block prompts", async () => {
  const id = setup({ agent_status: "idle" }, IDLE_WITH_QUOTED_FOOTER);
  assert.deepEqual(await herdr.promptPane(id, "next question", "c3"), { ok: true });
  assert.equal(typedCalls().filter((c) => c[0] === "agent" && c[1] === "prompt").length, 1);
});

test("without a composer, only a footer on the last content rows counts as a dialog", () => {
  assert.equal(hasVisibleDialog(["● Footer text:", "  Enter to select · ↑/↓ to navigate · Esc to cancel", "", "● Anything else?"]), false);
  assert.equal(hasVisibleDialog(["  1. Yes", "  2. No", "", "Enter to select · ↑/↓ to navigate · Esc to cancel"]), true);
  // Claude wraps a long footer onto two rows.
  assert.equal(hasVisibleDialog(["  1. Yes", "  2. No", "", "Enter to select · Tab/Arrow keys to navigate · ctrl+g to", "edit in Vim · Esc to cancel"]), true);
  assert.equal(hasVisibleDialog(["Enter to select · ↑/↓ to navigate · Esc to cancel", "● Done."]), false);
});

test("the stale-question guard accepts wrapped or enriched text either way, and still refuses a different question", async () => {
  const ok = await performSessionDialogAction("t1", { action: "pick", index: 1, question: "Which Sam should get access to the shared drive", step: 0 }, 1, deps(() => {}));
  assert.equal(ok.via, "pick");
  const longer = `${QUESTION} (and the wiki)`;
  assert.equal((await performSessionDialogAction("t1", { action: "pick", index: 1, question: longer, step: 0 }, 1, deps(() => {}))).via, "pick");
  await assert.rejects(
    () => performSessionDialogAction("t1", { action: "pick", index: 1, question: "Which role should they get?", step: 0 }, 1, deps(() => {})),
    (err: { code?: string }) => err.code === "dialog_changed",
  );
});

test("a queued first prompt stops retrying after repeated refusals, stays queued, and goes once the pane moves on", async () => {
  const paneId = setup({ agent_status: "idle" }, `${Q1_SCREEN}\n`);
  const threadId = createThread({ id: "t-pending", userId: 1, title: "t" }).id;
  getDb().prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, pending_prompt) VALUES (?, ?, 'claude', ?, 'first prompt')").run(threadId, paneId, tmp);
  const pending = () => (getDb().prepare("SELECT pending_prompt FROM agent_sessions WHERE thread_id = ?").get(threadId) as { pending_prompt: string | null }).pending_prompt;
  const reads = () => readFileSync(`${sock}.log`, "utf8").split("\n").filter((l) => l.includes('"read"')).length;
  for (let i = 0; i < PENDING_PROMPT_MAX_REFUSALS; i++) assert.equal(await flushPendingPrompt(threadId), false);
  assert.equal(pending(), "first prompt");
  const before = reads();
  assert.equal(await flushPendingPrompt(threadId), false);
  assert.equal(reads(), before, "no further attempts once the cap is hit");
  assert.equal(pending(), "first prompt", "still queued");
  assert.deepEqual(typedCalls(), []);

  const state = JSON.parse(readFileSync(`${sock}.json`, "utf8"));
  state.screens[paneId] = IDLE_WITH_QUOTED_FOOTER;
  writeFileSync(`${sock}.json`, JSON.stringify(state));
  resetPendingPromptRefusals(threadId);
  assert.equal(await flushPendingPrompt(threadId), true);
  assert.equal(pending(), null);
  assert.equal(typedCalls().filter((c) => c[0] === "agent" && c[1] === "prompt").length, 1);
});

// Captured from Claude Code 2.1.337 at 80 columns: the cursor on Next keeps the Vim hint, and the footer wraps.
const ON_NEXT_ROW = [
  "←  ☒ People  ☐ Role  ✔ Submit  →",
  "",
  " Which people should get access to the shared drive and the staging site? Pick",
  " everyone who needs it.",
  "",
  "  1. [✔] Sam Rivera",
  "         Engineering",
  "  2. [ ] Sam Okafor",
  "         Support",
  "  3. [ ] Sam Lindqvist",
  "         Design",
  "  4. [✔] custom one",
  "❯    Next",
  "  5. Chat about this",
  "",
  "Enter to select · Tab/Arrow keys to navigate · ctrl+g to edit in Vim · Esc to",
  "cancel",
].join("\n");

test("cursor on Claude's Next row: the free-text row is the last checkbox, the field isn't focused, and moves count the Next stop", () => {
  const c = parseDialogOptions(ON_NEXT_ROW, { harness: "claude", activeTab: 0 })!;
  assert.equal(c.selectedSubmitRow, true);
  assert.equal(c.freeText, 3);
  assert.equal(c.freeTextValue, "custom one");
  assert.equal(c.editingFreeText, false);
  assert.equal(c.chat, 4);
  assert.deepEqual(planDialogAction(c, { type: "pick", index: 0 }), ["Up", "Up", "Up", "Up", "Enter"]);
  assert.deepEqual(planDialogAction(c, { type: "chat" }), ["Down", "Enter"]);
  assert.deepEqual(planDialogAction(c, { type: "advance" }), ["Enter"]);
  assert.equal(hasVisibleDialog(ON_NEXT_ROW.split("\n")), true, "a footer wrapped onto two rows still counts");
});

test("server: a working pane showing a question reads as blocked with its dialog, so the card can answer it", async () => {
  const id = setup({ agent_status: "working" }, `${"● Earlier reply\n".repeat(5)}\n${Q1_SCREEN}\n`);
  const screen = await herdr.readPane(id, 120, false, null, { includeQuestions: false });
  assert.equal(screen.status, "blocked");
  assert.match(String(screen.dialog_text), /Chat about this/);
  const idle = setup({ agent_status: "working" }, IDLE_WITH_QUOTED_FOOTER);
  const plain = await herdr.readPane(idle, 120, false, null, { includeQuestions: false });
  assert.equal(plain.status, "working", "a footer quoted above the composer isn't a dialog");
  assert.equal(plain.dialog_text, null);
});

test("server: a pane with an unrecognized agent isn't refused by the screen check", async () => {
  const id = setup({ agent: "opencode", agent_status: "idle" }, `${Q1_SCREEN}\n`);
  assert.deepEqual(await herdr.promptPane(id, "hello", "c-unknown"), { ok: true });
});

test("planner: Back at step 0 is refused, and approve/deny prompts commit with their digit", () => {
  const c = parseDialogOptions(Q1_SCREEN, { harness: "claude", activeTab: 0 })!;
  assert.equal(planDialogAction(c, { type: "back" }), null);
  const permission = parseDialogOptions("Do you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again\n  3. No\n\nEsc to cancel")!;
  assert.equal(permission.kind, "permission");
  assert.deepEqual(planDialogAction(permission, { type: "pick", index: 2 }), ["3"]);
});

test("a stale tap whose label no longer names the row at its index is refused", async () => {
  await assert.rejects(
    () => performSessionDialogAction("t1", { action: "pick", index: 1, label: "Sam Rivera", question: QUESTION, step: 0 }, 1, deps(() => {})),
    (err: { code?: string }) => err.code === "dialog_changed",
  );
  const sent: unknown[][] = [];
  await performSessionDialogAction("t1", { action: "pick", index: 1, label: "Sam Okafor", question: QUESTION, step: 0 }, 1, deps((st) => sent.push(st)));
  assert.equal(sent.length, 1);
});

test("Chat about this: an unreadable screen after the keys isn't taken as closed", async () => {
  let reads = 0;
  let prompted = false;
  const d = deps(() => {});
  d.actOnDialog = (async (_p: string, plan: (s: Record<string, unknown>) => Promise<{ steps: unknown[]; meta?: unknown } | null> | { steps: unknown[]; meta?: unknown } | null) => {
    const planned = await plan({ status: "blocked", harness: "claude", dialog_text: Q1_SCREEN, dialog_active_tab: 0, dialog_questions: PENDING });
    return { sent: true, screen: null, meta: planned!.meta };
  }) as ServiceModule.DialogActionDeps["actOnDialog"];
  d.readPane = (async () => (++reads < 3 ? { status: "blocked", dialog_text: Q1_SCREEN } : { status: "idle", dialog_text: null })) as ServiceModule.DialogActionDeps["readPane"];
  d.promptSession = (async () => { assert.ok(reads >= 3, "prompted only after the dialog closed"); prompted = true; return { ok: true }; }) as ServiceModule.DialogActionDeps["promptSession"];
  await performSessionDialogAction("t1", { action: "chat", text: "let's discuss", question: QUESTION, step: 0 }, null, d);
  assert.equal(prompted, true);
});

test("a long custom answer writes no file when the dialog has no text field to point it at", async () => {
  const noField = { status: "blocked", harness: "claude", dialog_text: "Pick one?\n\n❯ 1. Red\n  2. Blue\n\nEnter to select · ↑/↓ to navigate · Esc to cancel", dialog_active_tab: null, dialog_questions: null };
  const d = deps(() => {});
  d.readPane = (async () => noField) as ServiceModule.DialogActionDeps["readPane"];
  d.actOnDialog = (async (_p: string, plan: (s: Record<string, unknown>) => unknown) => ({ sent: !!(await plan(noField)), screen: noField })) as ServiceModule.DialogActionDeps["actOnDialog"];
  const before = (getDb().prepare("SELECT COUNT(*) AS n FROM attachments").get() as { n: number }).n;
  await assert.rejects(
    () => performSessionDialogAction("t1", { action: "custom", text: "x".repeat(9000), question: "Pick one?" }, 1, d),
    (err: { code?: string }) => err.code === "no_free_text",
  );
  assert.equal((getDb().prepare("SELECT COUNT(*) AS n FROM attachments").get() as { n: number }).n, before);
});
