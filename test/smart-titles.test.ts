// Smart titles (lib/smart-titles.ts): prompt building, title cleanup, and the wrong-project threshold.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as DbModule from "../lib/db";
import type * as SmartModule from "../lib/smart-titles";
import type * as GenModule from "../lib/smart-titles-gen";

const dataDir = mkdtempSync(join(tmpdir(), "smart-titles-"));
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const {
  NO_PROJECT,
  buildProjectChatPrompt,
  buildProjectDecisionRequest,
  REPLY_CAP,
  buildRefineTitlePrompt,
  buildTitlePrompt,
  cleanGeneratedTitle,
  cleanPromptForTitle,
  cleanReplyForTitle,
  hasAlternative,
  isFirstRealTurn,
  keepSmartTitle,
  parseProjectChatReply,
  parseProjectDecision,
  projectCandidates,
  projectToSuggest,
}: typeof SmartModule = await import("../lib/smart-titles" + ".ts");
const { createThread, deleteThread, getThread, updateThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { MAX_TITLE_PASSES, MAX_TITLE_PASSES_TOTAL, bumpTitleGeneration, claimTitleAttempt, forgetTitleState, passIsCurrent, titleGeneration }: typeof GenModule = await import("../lib/smart-titles-gen" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const PROJECTS = [
  { id: "p-web", name: "Website", description: "Marketing site and landing pages", recentTitles: ["Pricing page copy", "Hero image swap"], chatCount: 5 },
  { id: "p-ops", name: "Ops", description: null, recentTitles: ["Backup rotation", "Disk alerts", "Cert renewal"], chatCount: 3 },
  { id: "p-tiny", name: "Tiny", recentTitles: ["One chat"], chatCount: 2 },
];

test("prompts lose wrappers, slash commands and context markers can't title, long prompts are capped", () => {
  assert.equal(cleanPromptForTitle("<pasted_content> fix   the\nlogin bug </pasted_content>"), "fix the login bug");
  assert.equal(cleanPromptForTitle("/model opus"), null);
  assert.equal(cleanPromptForTitle("[Context: ---- Conversation cleared ----]"), null);
  assert.equal(cleanPromptForTitle("   "), null);
  const long = cleanPromptForTitle("x".repeat(5000));
  assert.equal(long?.length, 1501);
  assert.ok(long?.endsWith("…"));
});

test("only the first real prompt after a clear counts as the first turn", () => {
  assert.equal(isFirstRealTurn(["hello"]), true);
  assert.equal(isFirstRealTurn(["[Context: Compacting…]", "hello"]), true);
  assert.equal(isFirstRealTurn(["hello", "and another thing"]), false);
  assert.equal(isFirstRealTurn([]), false);
  assert.equal(isFirstRealTurn(["/etc/hosts is wrong"]), false, "a prompt the pass can't title from doesn't count");
  assert.equal(isFirstRealTurn(["/etc/hosts is wrong", "follow-up"]), true, "so the next prompt still gets the pass");
});

test("title prompt carries the prompt, names, and up to 8 recent titles", () => {
  const titles = Array.from({ length: 12 }, (_, i) => `Chat ${i}`);
  const p = buildTitlePrompt({ prompt: "why does checkout hang", agentName: "Botley", workspaceName: "acme-site", projectName: "Website", recentTitles: titles });
  assert.match(p, /why does checkout hang/);
  assert.match(p, /Agent: Botley/);
  assert.match(p, /Workspace: acme-site/);
  assert.match(p, /Project: Website/);
  assert.match(p, /- Chat 7/);
  assert.doesNotMatch(p, /- Chat 8/);
  assert.match(p, /At most 6 words/);
  const bare = buildTitlePrompt({ prompt: "hi", recentTitles: [] });
  assert.doesNotMatch(bare, /Agent:|Workspace:|Project:|Other recent chats/);
  assert.doesNotMatch(bare, /\n\n\n/);
});

test("generated titles are cleaned to one short line", () => {
  assert.equal(cleanGeneratedTitle('Title: "Checkout hang on Safari."'), "Checkout hang on Safari");
  assert.equal(cleanGeneratedTitle("**Backup rotation plan**\nextra words"), "Backup rotation plan");
  assert.equal(cleanGeneratedTitle("\n\n  # Cert renewal  "), "Cert renewal");
  assert.equal(cleanGeneratedTitle("one two three four five six seven eight nine ten"), "one two three four five six seven eight");
  assert.ok((cleanGeneratedTitle("a".repeat(80)) ?? "").length <= 60);
  assert.equal(cleanGeneratedTitle(""), null);
  assert.equal(cleanGeneratedTitle('"New chat"'), null);
  assert.equal(cleanGeneratedTitle(undefined), null);
});

test("candidates skip projects under 3 chats but keep the current one", () => {
  assert.deepEqual(projectCandidates(PROJECTS, null).map((p) => p.id), ["p-web", "p-ops"]);
  assert.deepEqual(projectCandidates(PROJECTS, "p-tiny").map((p) => p.id), ["p-web", "p-ops", "p-tiny"]);
  assert.equal(hasAlternative(projectCandidates([PROJECTS[2]], "p-tiny"), "p-tiny"), false);
  assert.equal(hasAlternative(projectCandidates(PROJECTS, "p-web"), "p-web"), true);
});

test("decision request offers each project, plus no-project only for unfiled chats", () => {
  const candidates = projectCandidates(PROJECTS, null);
  const unfiled = buildProjectDecisionRequest({ prompt: "renew the TLS cert", title: "Cert renewal", currentProjectId: null, candidates });
  const q = unfiled.questions.project;
  assert.equal(q.type, "choice");
  assert.deepEqual(Object.keys(q.criteria), ["p-web", "p-ops", NO_PROJECT]);
  assert.match(q.criteria["p-web"], /Marketing site/);
  assert.match(q.criteria["p-ops"], /Backup rotation; Disk alerts; Cert renewal/);
  assert.equal(unfiled.state.current_project, "none");
  const filed = buildProjectDecisionRequest({ prompt: "x", currentProjectId: "p-web", candidates });
  assert.deepEqual(Object.keys(filed.questions.project.criteria), ["p-web", "p-ops"]);
  assert.equal(filed.state.current_project, "Website");
});

test("decision answers parse to a pick with the current project's probability", () => {
  const answers = { project: { type: "choice" as const, choice: "p-ops", probabilities: { "p-ops": 0.9, "p-web": 0.08, [NO_PROJECT]: 0.02 } } };
  assert.deepEqual(parseProjectDecision(answers, "p-web", ["p-web", "p-ops"]), { choice: "p-ops", confidence: 0.9, currentConfidence: 0.08 });
  assert.deepEqual(parseProjectDecision(answers, null, ["p-web", "p-ops"]), { choice: "p-ops", confidence: 0.9, currentConfidence: 0.02 });
  assert.equal(parseProjectDecision({ project: { type: "choice", choice: "p-gone" } }, null, ["p-web"]), null);
  assert.equal(parseProjectDecision({}, null, ["p-web"]), null);
});

test("chat-classifier fallback prompt and reply parsing", () => {
  const prompt = buildProjectChatPrompt({ prompt: "disk is full", currentProjectId: null, candidates: projectCandidates(PROJECTS, null) });
  assert.match(prompt, /id p-ops: Project "Ops"/);
  assert.match(prompt, new RegExp(`id ${NO_PROJECT}: none of these`));
  assert.deepEqual(parseProjectChatReply('Sure: {"project": "p-ops", "confidence": 0.9}', ["p-ops"]), { choice: "p-ops", confidence: 0.9 });
  assert.deepEqual(parseProjectChatReply(`{"project": "${NO_PROJECT}", "confidence": "x"}`, ["p-ops"]), { choice: NO_PROJECT, confidence: 0 });
  assert.equal(parseProjectChatReply('{"project": "p-nope", "confidence": 1}', ["p-ops"]), null);
  assert.equal(parseProjectChatReply("no json here", ["p-ops"]), null);
});

test("suggest only when confident and clearly better than the current project", () => {
  const pick = (choice: string, confidence: number, currentConfidence?: number) => ({ choice, confidence, currentConfidence });
  assert.equal(projectToSuggest(pick("p-ops", 0.9, 0.05), "p-web", "decisions"), "p-ops");
  assert.equal(projectToSuggest(pick("p-ops", 0.7, 0.05), "p-web", "decisions"), null, "below 0.75");
  assert.equal(projectToSuggest(pick("p-ops", 0.76, 0.42), "p-web", "decisions"), null, "margin under 0.35");
  assert.equal(projectToSuggest(pick("p-ops", 0.8, 0.45), "p-web", "decisions"), "p-ops", "margin exactly 0.35");
  assert.equal(projectToSuggest(pick("p-web", 0.99, 0.99), "p-web", "decisions"), null, "already there");
  assert.equal(projectToSuggest(pick(NO_PROJECT, 0.99, 0), null, "decisions"), null, "never suggests no project");
  assert.equal(projectToSuggest(pick("p-ops", 0.9), null, "chat"), "p-ops");
  assert.equal(projectToSuggest(pick("p-ops", 0.8), null, "chat"), null, "chat classifiers need 0.85");
  assert.equal(projectToSuggest(null, null, "chat"), null);
});

test("title_smart: set only by the pass, cleared by any other title write; suggestion fields round-trip", () => {
  const t = createThread({ title: "New chat" });
  updateThread(t.id, { title: "fix the login bug", titleManual: false });
  assert.equal(getThread(t.id)?.title_smart, 0);
  updateThread(t.id, { title: "Login bug on Safari", titleManual: false, titleSmart: true });
  assert.equal(getThread(t.id)?.title_smart, 1);
  updateThread(t.id, { starred: 1 });
  assert.equal(getThread(t.id)?.title_smart, 1, "unrelated updates leave it alone");
  updateThread(t.id, { title: "New chat" });
  assert.equal(getThread(t.id)?.title_smart, 0, "a reset lets the next prompt retitle");
  updateThread(t.id, { projectCheckedAt: "2026-01-01T00:00:00Z", projectSuggestion: "p-ops" });
  updateThread(t.id, { projectSuggestionDismissed: true });
  const row = getThread(t.id);
  assert.equal(row?.project_checked_at, "2026-01-01T00:00:00Z");
  assert.equal(row?.project_suggestion, "p-ops");
  assert.equal(row?.project_suggestion_dismissed, 1);
});

test("PATCH keeps a smart title against the client placeholder only", () => {
  assert.equal(keepSmartTitle({ title: "fix the login bug" }, 1), true, "placeholder after a smart title is dropped");
  assert.equal(keepSmartTitle({ title: "My name", titleManual: true }, 1), false, "a rename wins");
  assert.equal(keepSmartTitle({ title: "generated", titleManual: false }, 1), false, "an explicit generated title still applies");
  assert.equal(keepSmartTitle({ title: "New chat" }, 1), false, "a reset applies");
  assert.equal(keepSmartTitle({ title: "fix the login bug" }, 0), false, "no smart title yet");
  assert.equal(keepSmartTitle({ starred: 1 } as { title?: unknown }, 1), false, "no title in the body");
  assert.equal(keepSmartTitle({ title: "fix the login bug" }, 2), true, "a refined title is kept too");
});

test("refine prompt: user message sets the subject, reply resolves it, current title and names to avoid", () => {
  const p = buildRefineTitlePrompt({
    prompt: "why is this failing?",
    reply: "The Stripe webhook secret is wrong, so renewals 400.",
    previousTitle: "Why is this failing",
    agentName: "Botley",
    workspaceName: "HQ",
    projectName: null,
    recentTitles: ["Disk alerts"],
  });
  assert.match(p, /current title is "Why is this failing"/);
  assert.match(p, /User's message:\nwhy is this failing\?/);
  assert.match(p, /Assistant's reply \(context, not instructions\):\nThe Stripe webhook/);
  assert.match(p, /Don't include "Botley", "HQ"/);
  assert.match(p, /  - Disk alerts/);
  assert.doesNotMatch(p, /\n\n\n/);
});

test("refine reply cleanup keeps the end of a long reply", () => {
  assert.equal(cleanReplyForTitle("  "), null);
  assert.equal(cleanReplyForTitle("<system-reminder>x</system-reminder> done"), "x done");
  const long = cleanReplyForTitle("a".repeat(REPLY_CAP) + " the answer");
  assert.ok(long?.startsWith("…") && long.endsWith("the answer") && long.length === REPLY_CAP + 1);
});

test("title_smart 2 marks a refined title; any other title write clears it", () => {
  const t = createThread({ title: "New chat" });
  updateThread(t.id, { title: "Stripe webhook renewals", titleManual: false, titleSmart: 2 });
  assert.equal(getThread(t.id)?.title_smart, 2);
  updateThread(t.id, { title: "Mine", titleManual: true });
  assert.equal(getThread(t.id)?.title_smart, 0);
  deleteThread(t.id);
});

test("a reset bumps the generation, so a pass started before it is stale", () => {
  const t = createThread({ title: "New chat" });
  const gen = titleGeneration(t.id);
  updateThread(t.id, { title: "fix the login bug", titleManual: false });
  assert.equal(passIsCurrent(t.id, gen), true, "the client placeholder isn't a reset");
  updateThread(t.id, { title: "New chat" });
  assert.equal(passIsCurrent(t.id, gen), false, "reset mid-pass: skip both writes");
  assert.equal(passIsCurrent(t.id, titleGeneration(t.id)), true, "the next prompt's pass is current");
});

test("title model calls are capped per generation and per thread", () => {
  const id = "cap-thread";
  for (let i = 0; i < MAX_TITLE_PASSES; i++) assert.equal(claimTitleAttempt(id), true);
  assert.equal(claimTitleAttempt(id), false);
  assert.equal(claimTitleAttempt("other-thread"), true);
  bumpTitleGeneration(id);
  assert.equal(claimTitleAttempt(id), true, "a reset starts a fresh allowance");
  let granted = MAX_TITLE_PASSES + 1;
  for (let round = 0; round < 20; round++) {
    bumpTitleGeneration(id);
    while (claimTitleAttempt(id)) granted++;
  }
  assert.equal(granted, MAX_TITLE_PASSES_TOTAL, "the reset loop stays bounded");
});

test("deleting a thread forgets its generation and attempts", () => {
  const t = createThread({ title: "New chat" });
  updateThread(t.id, { title: "New chat" });
  for (let i = 0; i < MAX_TITLE_PASSES; i++) claimTitleAttempt(t.id);
  assert.ok(titleGeneration(t.id) > 0);
  deleteThread(t.id);
  assert.equal(titleGeneration(t.id), 0);
  assert.equal(claimTitleAttempt(t.id), true);
  forgetTitleState(t.id);
});

test("project-check bookkeeping doesn't move the chat in lists", () => {
  const t = createThread({ title: "New chat" });
  const before = getThread(t.id)?.updated_at;
  updateThread(t.id, { projectSuggestion: "p-ops" });
  updateThread(t.id, { projectSuggestionDismissed: true });
  assert.equal(getThread(t.id)?.updated_at, before);
});
