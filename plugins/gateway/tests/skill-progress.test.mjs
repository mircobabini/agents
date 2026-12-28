import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProgressLine } from "../src/runtime/skills/progress.js";

test("readProgressLine returns the last non-empty line", () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-progress-test-"));
  const file = join(dir, "p.log");
  writeFileSync(file, "Phase 1: scoping\nPhase 2: searching (12/30 queries)\n\n  \n");
  assert.equal(readProgressLine(file), "Phase 2: searching (12/30 queries)");
});

test("readProgressLine caps long lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-progress-test-"));
  const file = join(dir, "p.log");
  writeFileSync(file, "x".repeat(1000));
  assert.equal(readProgressLine(file).length, 300);
});

test("readProgressLine is null for a missing, empty, or unset file", () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-progress-test-"));
  writeFileSync(join(dir, "empty.log"), "\n\n");
  assert.equal(readProgressLine(join(dir, "nope.log")), null);
  assert.equal(readProgressLine(join(dir, "empty.log")), null);
  assert.equal(readProgressLine(null), null);
});

// --- Transcript-driven activity log -----------------------------------------

import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import {
  appendProgressLine, claudeConfigDir, claudeProjectSlug, collectProgress, createProgressState,
  clip, describeToolUse, findClaudeTranscript, formatProgressNote, lineGapMs, parseTranscriptLine,
  progressSettings, readTranscriptEvents, summarizeEventsDeterministic, summarizeEventsWithModel,
  trackTranscript, PROGRESS_LINE_GAP_MS, PROGRESS_LINE_GAP_LATE_MS,
} from "../src/runtime/skills/progress.js";
import { start } from "../src/runtime/skills/runner.js";
import { registerWorkerKind } from "../src/runtime/skills/workers/index.js";

const assistantLine = (content, extra = {}) => `${JSON.stringify({ type: "assistant", message: { role: "assistant", content }, ...extra })}\n`;
const textLine = (text) => assistantLine([{ type: "text", text }]);
const toolLine = (name, input) => assistantLine([{ type: "tool_use", id: "t1", name, input }]);
const userLine = () => `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "x".repeat(200) }] } })}\n`;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "skill-transcript-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("claudeProjectSlug matches Claude Code's projects/<slug> naming", () => {
  assert.equal(claudeProjectSlug("/srv/agent/.sandboxes/job-demo-abc123/workspace"), "-srv-agent--sandboxes-job-demo-abc123-workspace");
});

test("claudeConfigDir prefers the worker env, treats undefined as unset", () => {
  assert.equal(claudeConfigDir({ CLAUDE_CONFIG_DIR: "/tmp/ws/.claude" }), "/tmp/ws/.claude");
  assert.match(claudeConfigDir({ CLAUDE_CONFIG_DIR: undefined }), /\.claude$/);
});

test("findClaudeTranscript finds the session file by slug, then by scan", (t) => {
  const config = tempDir(t);
  const sessionId = "11111111-2222-4333-8444-555555555555";
  assert.equal(findClaudeTranscript({ configDir: config, cwd: "/work/a", sessionId }), null);
  mkdirSync(join(config, "projects", "-work-a"), { recursive: true });
  writeFileSync(join(config, "projects", "-work-a", `${sessionId}.jsonl`), "");
  assert.equal(findClaudeTranscript({ configDir: config, cwd: "/work/a", sessionId }), join(config, "projects", "-work-a", `${sessionId}.jsonl`));
  mkdirSync(join(config, "projects", "-hashed-slug"), { recursive: true });
  writeFileSync(join(config, "projects", "-hashed-slug", "other.jsonl"), "");
  assert.equal(findClaudeTranscript({ configDir: config, cwd: "/very/long/cwd", sessionId: "other" }), join(config, "projects", "-hashed-slug", "other.jsonl"));
});

test("parseTranscriptLine keeps assistant text, active todo, and tool labels only", () => {
  assert.deepEqual(parseTranscriptLine(textLine("Running the suite now.")), [{ kind: "text", text: "Running the suite now." }]);
  assert.deepEqual(parseTranscriptLine(userLine()), []);
  assert.deepEqual(parseTranscriptLine(assistantLine([{ type: "text", text: "sidechain" }], { isSidechain: true })), []);
  assert.deepEqual(parseTranscriptLine("{not json"), []);
  assert.deepEqual(parseTranscriptLine(toolLine("TodoWrite", { todos: [
    { content: "Write tests", activeForm: "Writing tests", status: "in_progress" },
    { content: "Ship", status: "pending" },
  ] })), [{ kind: "todo", text: "Writing tests" }]);
  assert.deepEqual(parseTranscriptLine(toolLine("Read", { file_path: "/w/src/app.js" })), [{ kind: "tool", label: "read app.js" }]);
});

test("describeToolUse labels common tools and skips bookkeeping", () => {
  assert.equal(describeToolUse("Bash", { command: "npm test\necho done", description: "Run the tests" }), "Run the tests");
  assert.equal(describeToolUse("Bash", { command: "npm test\necho done" }), "ran `npm test`");
  assert.equal(describeToolUse("Edit", { file_path: "/w/lib/x.js" }), "edited x.js");
  assert.equal(describeToolUse("WebFetch", { url: "https://example.com/a/b" }), "fetched example.com");
  assert.equal(describeToolUse("mcp__memory__recall_memory", {}), "used memory.recall_memory");
  assert.equal(describeToolUse("ToolSearch", {}), null);
});

test("readTranscriptEvents reads incrementally and leaves a partial line for later", (t) => {
  const file = join(tempDir(t), "s.jsonl");
  writeFileSync(file, textLine("First step."));
  let r = readTranscriptEvents(file, 0);
  assert.deepEqual(r.events.map((e) => e.text), ["First step."]);
  const afterFirst = r.offset;
  appendFileSync(file, textLine("Second step.") + textLine("Third").slice(0, 20));
  r = readTranscriptEvents(file, afterFirst);
  assert.deepEqual(r.events.map((e) => e.text), ["Second step."]);
  assert.deepEqual(readTranscriptEvents(file, r.offset).events, []);
  appendFileSync(file, textLine("Third").slice(20));
  assert.deepEqual(readTranscriptEvents(file, r.offset).events.map((e) => e.text), ["Third"]);
  assert.deepEqual(readTranscriptEvents(join(tempDir(t), "missing.jsonl"), 0), { events: [], offset: 0 });
});

test("readTranscriptEvents only reads the tail of a large backlog", (t) => {
  const file = join(tempDir(t), "s.jsonl");
  writeFileSync(file, textLine("Old news.") + userLine().repeat(50) + textLine("Fresh news."));
  const r = readTranscriptEvents(file, 0, 600);
  assert.deepEqual(r.events.map((e) => e.text), ["Fresh news."]);
});

test("summarizeEventsDeterministic prefers narration, then the todo, then tools", () => {
  assert.equal(summarizeEventsDeterministic([
    { kind: "text", text: "Old." },
    { kind: "tool", label: "read a.js" },
    { kind: "text", text: "**Tests pass** on the branch. Next I'll open the PR:\n```\ncode\n```" },
  ]), "Tests pass on the branch.");
  assert.equal(summarizeEventsDeterministic([{ kind: "todo", text: "Writing tests" }, { kind: "tool", label: "read a.js" }]), "Writing tests");
  assert.equal(summarizeEventsDeterministic([
    { kind: "tool", label: "read a.js" }, { kind: "tool", label: "read b.js" },
    { kind: "tool", label: "edited a.js" }, { kind: "tool", label: "ran `npm test`" }, { kind: "tool", label: "read a.js" },
  ]), "Read b.js, edited a.js, ran `npm test` (+1 more).");
  assert.equal(summarizeEventsDeterministic([]), null);
});

test("summarizeEventsWithModel returns the model's line and is null on error or timeout", async () => {
  const events = [{ kind: "text", text: "Working." }];
  const resolveModel = () => ({});
  let seen;
  const ok = await summarizeEventsWithModel(events, {
    modelId: "m", resolveModel,
    generate: async (args) => { seen = args; return { text: ' "Wiring the runner to the new log." \n' }; },
  });
  assert.equal(ok, "Wiring the runner to the new log.");
  assert.match(seen.prompt, /said: Working\./);
  assert.ok(seen.abortSignal);
  assert.equal(await summarizeEventsWithModel(events, { modelId: "m", resolveModel, generate: async () => { throw new Error("boom"); } }), null);
  assert.equal(await summarizeEventsWithModel(events, { modelId: "m", resolveModel: () => { throw new Error("no key"); } }), null);
  assert.equal(await summarizeEventsWithModel(events, { modelId: "m", resolveModel, timeoutMs: 20, generate: () => new Promise(() => {}) }), null);
  assert.equal(await summarizeEventsWithModel(events, { modelId: null }), null);
});

test("progressSettings defaults to the classifier model and clamps max_lines", () => {
  assert.ok(progressSettings({}).summaryModel);
  assert.equal(progressSettings({}).maxLines, 10);
  assert.equal(progressSettings({ skills: { progress: { summary_model: "off", max_lines: 40 } } }).summaryModel, null);
  assert.equal(progressSettings({ skills: { progress: { summary_model: false, max_lines: 1 } } }).maxLines, 3);
  assert.equal(progressSettings({ skills: { progress: { summary_model: "acme/tiny" } } }).summaryModel, "acme/tiny");
});

test("lineGapMs widens after the first ten minutes", () => {
  assert.equal(lineGapMs(5 * 60_000), PROGRESS_LINE_GAP_MS);
  assert.equal(lineGapMs(12 * 60_000), PROGRESS_LINE_GAP_LATE_MS);
});

test("appendProgressLine dedupes and collapses past maxLines", () => {
  const state = createProgressState({ maxLines: 3 });
  for (const text of ["a", "a", "b", "c", "d"]) appendProgressLine(state, text, 0);
  assert.deepEqual(state.lines.map((l) => l.text), ["b", "c", "d"]);
  assert.equal(state.dropped, 1);
});

test("collectProgress: one summarized line per gap, nothing when idle, milestones first", async (t) => {
  const dir = tempDir(t);
  const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const projectDir = join(dir, "config", "projects", claudeProjectSlug("/work"));
  mkdirSync(projectDir, { recursive: true });
  const transcript = join(projectDir, `${sessionId}.jsonl`);
  const progressFile = join(dir, "progress.log");
  const state = createProgressState({ summaryModel: "m" });
  trackTranscript(state, { sessionId, configDir: join(dir, "config"), cwd: "/work" });
  const calls = [];
  const summarize = async (events) => { calls.push(events.length); return calls.length === 1 ? null : `summary ${calls.length}`; };
  const t0 = 1_000_000;
  const tick = (min) => collectProgress(state, { now: t0 + min * 60_000, startedAt: t0, progressFile, summarize });

  assert.equal(await tick(1), false, "no transcript yet");
  writeFileSync(transcript, textLine("Reading the code.") + toolLine("Read", { file_path: "/work/a.js" }));
  assert.equal(await tick(1), true, "model failed, deterministic fallback");
  assert.equal(state.lines.at(-1).text, "Reading the code.");
  assert.equal(await tick(2), false, "nothing new");
  appendFileSync(transcript, toolLine("Edit", { file_path: "/work/a.js" }));
  assert.equal(await tick(2), false, "inside the gap");
  assert.equal(await tick(3), true);
  assert.equal(state.lines.at(-1).text, "summary 2");
  appendFileSync(transcript, textLine("Pending narration."));
  writeFileSync(progressFile, "Phase 2: testing\n");
  assert.equal(await tick(3.5), true, "a milestone skips the gap");
  assert.equal(state.lines.at(-1).text, "Phase 2: testing");
  assert.equal(await tick(6), false, "the milestone consumed the pending transcript events");
  assert.equal(calls.length, 2);
});

test("formatProgressNote escapes for Slack, not Discord, and shows collapsed lines", () => {
  const state = createProgressState({ maxLines: 3 });
  const t0 = 0;
  for (const [min, text] of [[1, "a"], [2, "b"], [4, "Compared <a> & <b>"], [6, "d"]]) appendProgressLine(state, text, t0 + min * 60_000);
  const slack = formatProgressNote({ skillName: "demo", elapsed: "7m", state, startedAt: t0 });
  assert.equal(slack, [
    "_Still working on `demo` (7m elapsed)..._",
    "_…1 earlier update_",
    "• 2m: b",
    "• 4m: Compared &lt;a&gt; &amp; &lt;b&gt;",
    "• 6m: d",
  ].join("\n"));
  assert.match(formatProgressNote({ skillName: "demo", elapsed: "7m", state, startedAt: t0, platform: "discord" }), /Compared <a> & <b>/);
  assert.match(formatProgressNote({ skillName: "demo", elapsed: "9m", state, startedAt: t0, finished: true }), /^_Worked on `demo` for 9m\._\n/);
  assert.equal(formatProgressNote({ skillName: "demo", elapsed: "5s", state: createProgressState(), startedAt: 0 }), "_Still working on `demo` (5s elapsed)..._");
});

const progressWorkerStarts = [];
registerWorkerKind("progress-stub", class extends EventEmitter {
  async start(args) {
    progressWorkerStarts.push(args);
    writeFileSync(args.env.SKILL_PROGRESS_FILE, "Phase 1: scoping\n");
    setTimeout(() => this.emit("close", 0), 50);
    return { started: Date.now() };
  }
  async kill() { return false; }
});

test("runner: progress-file milestones join the in-place note, which ends with a final header", async () => {
  const posts = [];
  const updates = [];
  const client = {
    chat: {
      postMessage: async (msg) => { posts.push(msg.text); return { ts: String(posts.length) }; },
      update: async (msg) => { updates.push(msg); return {}; },
    },
    files: { uploadV2: async () => ({}) },
  };
  const handle = await start({
    deployment: { memory: { enabled: false }, skills: { home: tmpdir(), progress: { summary_model: "off" } } },
    userId: "U_TEST_001", userName: "Test User", channelId: "C_TEST_001", threadTs: "1.1", client,
    skillName: "synthetic-skill",
    frontmatter: { worker: "progress-stub", cache: "false" },
    body: "Produce the report.",
  });
  await new Promise((resolve) => handle.on("close", resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(progressWorkerStarts.at(-1).args, [], "non-claude workers get no session id");
  assert.equal(progressWorkerStarts.at(-1).env.SKILL_USER_ID, "U_TEST_001", "every worker learns who started the job");
  assert.equal(progressWorkerStarts.at(-1).env.SKILL_USER_NAME, "Test User");
  const note = posts.find((p) => p.startsWith("_Still working on `synthetic-skill`"));
  assert.ok(note, posts.join("\n"));
  assert.match(note, /\n• 1m: Phase 1: scoping$/);
  assert.ok(!posts.some((p) => /^_`synthetic-skill` \(/.test(p)), "no separate milestone reply");
  const final = updates.at(-1);
  assert.equal(final?.ts, String(posts.indexOf(note) + 1));
  assert.match(final.text, /^_Worked on `synthetic-skill` for \d+s\._\n• 1m: Phase 1: scoping$/);
});

test("clip collapses whitespace, cuts to max with an ellipsis, and keeps 0/false", () => {
  assert.equal(clip("  a \n  b  ", 10), "a b");
  assert.equal(clip("abcdef ghij", 8), "abcdef…");
  assert.equal(clip(null, 5), "");
  assert.equal(clip(0, 5), "0");
  assert.equal(clip(false, 5), "false");
});
