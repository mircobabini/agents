// Claude transcript parsing (lib/sessions/transcript.js): one marker per compaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const { parseClaude, claudeWanted, pendingQuestionsIn, toolSummary, _resetCaches } = await import("../lib/sessions/transcript" + ".js");
import { mkdtemp, writeFile, rm, stat as fsStat, open as fsOpen } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ts = "2026-11-09T07:20:25.300Z";
// The lines Claude Code 2.1.319 writes for one idle compaction, in order.
const idleCompaction = [
  { type: "system", subtype: "compact_boundary", content: "Conversation compacted", uuid: "b1", timestamp: ts, compactMetadata: { trigger: "auto" } },
  { type: "user", isCompactSummary: true, uuid: "s1", timestamp: ts, message: { role: "user", content: "This session is being continued from a previous conversation…" } },
  { type: "system", subtype: "informational", uuid: "i1", timestamp: ts, content: 'Compacted while idle, before the prompt cache expired · turn off with "idleCompaction": false in settings.json' },
];

test("one compaction renders one marker", () => {
  const items = idleCompaction.flatMap((o) => parseClaude(o)).map((e: { item?: { text: string } }) => e.item?.text);
  assert.deepEqual(items, ["Conversation compacted"]);
});

test("other informational notices still show", () => {
  const items = parseClaude({ type: "system", subtype: "informational", uuid: "i2", timestamp: ts, content: "Model switched to Sonnet" });
  assert.equal(items[0]?.item?.text, "Model switched to Sonnet");
});

test("long sends lose Claude Code's pasted_content wrapper", () => {
  const out = parseClaude({ type: "user", uuid: "u1", timestamp: ts, message: { role: "user", content: '<pasted_content id="43da">\nFirst line.\nSecond line.\n</pasted_content id="43da">' } });
  assert.equal(out[0].item.text, "First line.\nSecond line.");
});

// A prompt typed while Claude is mid-turn, as Claude Code writes it.
const queued = (prompt: unknown, extra: Record<string, unknown> = {}) => ({
  parentUuid: "p1", isSidechain: false, type: "attachment", uuid: "q1", timestamp: ts,
  attachment: { type: "queued_command", prompt, commandMode: "prompt", origin: { kind: "human" }, humanTurn: true, ...extra },
});

test("prompts queued mid-turn show as user turns", () => {
  const out = parseClaude(queued("Botley is an admin now."));
  assert.deepEqual(out, [{ item: { id: "q1", role: "user", text: "Botley is an admin now.", ts } }]);
});

test("task notifications and peer messages queued mid-turn stay hidden", () => {
  assert.deepEqual(parseClaude(queued("<task-notification>…</task-notification>", { commandMode: "task-notification", origin: { kind: "task-notification" } })), []);
  assert.deepEqual(parseClaude(queued("hi from a peer", { origin: { kind: "peer" }, humanTurn: false })), []);
});

test("the line pre-filter keeps queued prompts and still skips other attachments", () => {
  assert.equal(claudeWanted(JSON.stringify(queued("steer")).slice(0, 400)), true);
  assert.equal(claudeWanted('{"parentUuid":"p1","isSidechain":false,"attachment":{"type":"hook_success"}}'), false);
  assert.equal(claudeWanted('{"parentUuid":"p1","isSidechain":false,"attachment":{"type":"queued_command","commandMode":"task-notification","prompt":"<task-notification>'), false);
});

test("a queued prompt with an image shows the text and the image count", () => {
  const out = parseClaude(queued([{ type: "text", text: "look" }, { type: "image", source: {} }]));
  assert.equal(out[0].item.text, "look\n[1 image]");
});

test("toolSummary shows the question text for AskUserQuestion / request_user_input / ask_question", () => {
  const s1 = toolSummary("AskUserQuestion", { questions: [{ header: "Color", question: "Pick a color?" }, { header: "Size", question: "Pick a size?" }] });
  assert.equal(s1.summary, "Pick a color? (+1 more)");
  const s2 = toolSummary("ask_question", { questions: JSON.stringify([{ question: "Ready?" }]) });
  assert.equal(s2.summary, "Ready?");
});

test("pendingQuestionsIn extracts unanswered questions for Claude, Codex, and Antigravity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pending-q-"));
  try {
    // Claude Code: pending -> answered
    const claudeFile = join(dir, "claude.jsonl");
    const claudeAsk = JSON.stringify({
      type: "assistant",
      isSidechain: false,
      message: {
        role: "assistant",
        content: [{
          type: "tool_use",
          id: "toolu_1",
          name: "AskUserQuestion",
          input: { questions: [{ header: "Color", question: "Pick a color?", multiSelect: false, options: [{ label: "Red", description: "Warm", preview: "#f00" }] }] },
        }],
      },
    });
    await writeFile(claudeFile, `${claudeAsk}\n`);
    const cq = await pendingQuestionsIn({ source: "claude", path: claudeFile });
    assert.equal(cq?.length, 1);
    assert.equal(cq![0].header, "Color");
    assert.equal(cq![0].options[0].preview, "#f00");

    const claudeRes = JSON.stringify({
      type: "user",
      isSidechain: false,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Answered" }] },
    });
    await writeFile(claudeFile, `${claudeAsk}\n${claudeRes}\n`);
    assert.equal(await pendingQuestionsIn({ source: "claude", path: claudeFile }), null);

    // Codex: pending -> answered
    const codexFile = join(dir, "codex.jsonl");
    const codexAsk = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_1",
        arguments: JSON.stringify({ questions: [{ id: "q1", header: "Color", question: "Which color?", options: [{ label: "Blue", description: "Cool" }] }] }),
      },
    });
    await writeFile(codexFile, `${codexAsk}\n`);
    const xq = await pendingQuestionsIn({ source: "codex", path: codexFile });
    assert.equal(xq?.length, 1);
    assert.equal(xq![0].id, "q1");
    assert.equal(xq![0].options[0].label, "Blue");

    const codexOut = JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "call_1", output: "{}" } });
    await writeFile(codexFile, `${codexAsk}\n${codexOut}\n`);
    assert.equal(await pendingQuestionsIn({ source: "codex", path: codexFile }), null);

    // Antigravity: pending -> answered
    const agyFile = join(dir, "transcript.jsonl");
    const agyAsk = JSON.stringify({
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "ask_question", args: { questions: JSON.stringify([{ question: "Pick?", options: ["A", "B"], is_multi_select: true }]) } }],
    });
    await writeFile(agyFile, `${agyAsk}\n`);
    const aq = await pendingQuestionsIn({ source: "agy", path: agyFile });
    assert.equal(aq?.length, 1);
    assert.equal(aq![0].multiSelect, true);
    assert.deepEqual(aq![0].options.map((o: { label: string }) => o.label), ["A", "B"]);

    await writeFile(agyFile, `${agyAsk}\n${JSON.stringify({ type: "USER_INPUT", content: "A" })}\n`);
    assert.equal(await pendingQuestionsIn({ source: "agy", path: agyFile }), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pendingQuestionsIn caches results by (size, mtimeMs) and invalidates when the file changes", async () => {
  _resetCaches();
  const dir = await mkdtemp(join(tmpdir(), "pending-q-cache-"));
  try {
    const file = join(dir, "claude.jsonl");
    await writeFile(file, `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`);
    let opens = 0;
    const countingFs = {
      id: "counting",
      stat: fsStat,
      open: async (p: string, flags: string) => {
        opens++;
        return fsOpen(p, flags);
      },
    };
    assert.equal(await pendingQuestionsIn({ source: "claude", path: file, fs: countingFs }), null);
    assert.equal(opens, 1);
    // Repeated poll with unchanged size/mtime hits cache without re-opening the file.
    assert.equal(await pendingQuestionsIn({ source: "claude", path: file, fs: countingFs }), null);
    assert.equal(opens, 1);

    // Appending an AskUserQuestion invalidates the cache and reads once.
    const ask = JSON.stringify({
      type: "assistant",
      isSidechain: false,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_c", name: "AskUserQuestion", input: { questions: [{ header: "Q", question: "Continue?", options: [{ label: "Yes" }] }] } }],
      },
    });
    await writeFile(file, `${ask}\n`);
    const res = await pendingQuestionsIn({ source: "claude", path: file, fs: countingFs });
    assert.equal(res?.length, 1);
    assert.equal(opens, 2);
    // Subsequent unchanged poll serves cached questions without re-opening.
    assert.equal((await pendingQuestionsIn({ source: "claude", path: file, fs: countingFs }))?.length, 1);
    assert.equal(opens, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
