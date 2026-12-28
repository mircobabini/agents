import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CodexTranscriptReader } from "../src/session-bridge/transcripts/codex-transcript.mjs";

const sessionId = "01a077f6-62e2-78d1-be83-cb135101d417";
const threadId = sessionId;
const row = (type, payload, timestamp = "2026-09-06T18:00:00.000Z") => JSON.stringify({ timestamp, type, payload }) + "\n";
const meta = (overrides = {}) => row("session_meta", { id: threadId, session_id: sessionId, ...overrides });
const completed = (item, overrides = {}) => row("event_msg", {
  type: "item_completed", thread_id: threadId, turn_id: "turn-a", item, ...overrides,
});

async function fixture(t, content, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-transcript-"));
  const directory = path.join(root, "2026", "09", "06");
  await mkdir(directory, { recursive: true });
  const transcriptPath = path.join(directory, `rollout-2026-09-06T18-00-00-${threadId}.jsonl`);
  await writeFile(transcriptPath, content);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, transcriptPath, reader: new CodexTranscriptReader({ sessionId, threadId, transcriptRoot: root,
    transcriptPath, ...options }) };
}

test("projects only completed public user, commentary, and final items", async (t) => {
  const content = meta()
    + row("response_item", { type: "message", role: "developer", content: [{ type: "input_text", text: "secret instructions" }] })
    + row("response_item", { type: "reasoning", encrypted_content: "secret thought" })
    + completed({ type: "UserMessage", id: "user-a", client_id: null, content: [{ type: "text", text: "hello" }] })
    + completed({ type: "CommandExecution", id: "tool-a", command: "printenv SECRET", output: "secret" })
    + completed({ type: "AgentMessage", id: "comment-a", phase: "commentary", content: [{ type: "Text", text: "working" }] })
    + completed({ type: "AgentMessage", id: "final-a", phase: "final_answer", content: [{ type: "Text", text: "done" }] })
    + row("event_msg", { type: "task_complete", last_agent_message: "untrusted duplicate" });
  const { reader } = await fixture(t, content);
  const result = await reader.poll();
  assert.deepEqual(result.events.map(({ type }) => type), ["input", "output", "final"]);
  assert.deepEqual(result.events.map(({ text }) => text), ["hello", "working", "done"]);
  assert.equal(result.events[1].phase, "commentary");
  assert.equal(result.events[0].source, "terminal");
  assert.equal(result.events[0].clientUserMessageId, null);
  assert.equal(JSON.stringify(result.events).includes("secret"), false);
  assert.equal(JSON.stringify(result.events).includes("untrusted"), false);
});

test("preserves client request identity without guessing Slack provenance", async (t) => {
  const { reader } = await fixture(t, meta() + completed({ type: "UserMessage", id: "user-bridge",
    client_id: "durable-claim-123", content: [{ type: "text", text: "from bridge" }] }));
  const input = (await reader.poll()).events[0];
  assert.equal(input.clientUserMessageId, "durable-claim-123");
  assert.equal(input.source, "unknown");
});

test("rejects wrong metadata and cross-thread completed items", async (t) => {
  const wrongMeta = await fixture(t, meta({ id: "other" })
    + completed({ type: "AgentMessage", id: "a", phase: "final_answer", content: [{ type: "Text", text: "no" }] }));
  await assert.rejects(wrongMeta.reader.poll(), (error) => error.code === "SESSION_MISMATCH");

  const crossed = await fixture(t, meta() + completed(
    { type: "AgentMessage", id: "b", phase: "final_answer", content: [{ type: "Text", text: "no" }] },
    { thread_id: "child-thread" },
  ));
  await assert.rejects(crossed.reader.poll(), (error) => error.code === "SESSION_MISMATCH");
});

test("unknown phases, drafts, mixed content, and non-completed records fail closed", async (t) => {
  const content = meta()
    + row("response_item", { type: "message", role: "assistant", phase: "final_answer",
      content: [{ type: "output_text", text: "draft response item" }] })
    + completed({ type: "AgentMessage", id: "a", phase: null, content: [{ type: "Text", text: "ambiguous" }] })
    + completed({ type: "AgentMessage", id: "b", phase: "analysis", content: [{ type: "Text", text: "thought" }] })
    + completed({ type: "AgentMessage", id: "c", phase: "final_answer",
      content: [{ type: "Text", text: "safe prefix" }, { type: "ToolOutput", text: "unsafe" }] });
  const { reader } = await fixture(t, content);
  assert.deepEqual((await reader.poll()).events, []);
});

test("paginates complete lines with anchored cursors and holds partial UTF-8", async (t) => {
  const first = meta() + completed({ type: "UserMessage", id: "user", content: [{ type: "text", text: "héllo" }] });
  const { reader, transcriptPath } = await fixture(t, first, { maxEvents: 1 });
  const page1 = await reader.poll();
  assert.equal(page1.events.length, 1);
  assert.equal(page1.hasMore, false);
  const finalLine = Buffer.from(completed({ type: "AgentMessage", id: "final", phase: "final_answer",
    content: [{ type: "Text", text: "later ✓" }] }));
  const split = finalLine.indexOf(Buffer.from("✓")) + 1;
  await appendFile(transcriptPath, finalLine.subarray(0, split));
  const partial = await reader.poll(page1.cursor);
  assert.deepEqual(partial.events, []);
  assert.equal(partial.cursor.offset, page1.cursor.offset);
  await appendFile(transcriptPath, finalLine.subarray(split));
  const completedPage = await reader.poll(partial.cursor);
  assert.equal(completedPage.events[0].text, "later ✓");
});

test("detects truncation without replay and pins cursor identity", async (t) => {
  const { reader, transcriptPath } = await fixture(t, meta() + completed({ type: "UserMessage", id: "u",
    content: [{ type: "text", text: "hello" }] }));
  const first = await reader.poll();
  await writeFile(transcriptPath, meta() + completed({ type: "AgentMessage", id: "new", phase: "final_answer",
    content: [{ type: "Text", text: "must not replay" }] }));
  const reset = await reader.poll(first.cursor);
  assert.deepEqual(reset.events, []);
  assert.equal(reset.reset.reason, "truncation");
  assert.equal(reset.cursor.verifiedSessionMeta, false);
  await assert.rejects(reader.poll({ ...reset.cursor, sessionId: "other" }), (error) => error.code === "CURSOR_MISMATCH");
});

test("rejects transcript paths outside root and symlinked roots/files", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-transcript-safe-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "codex-transcript-outside-"));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  const target = path.join(outside, `rollout-x-${threadId}.jsonl`);
  await writeFile(target, meta());
  assert.throws(() => new CodexTranscriptReader({ sessionId, threadId, transcriptRoot: root, transcriptPath: target }),
    (error) => error.code === "TRANSCRIPT_MISMATCH");
  const linkedRoot = `${root}-link`;
  await symlink(root, linkedRoot);
  t.after(() => rm(linkedRoot, { force: true }));
  const nested = path.join(root, `rollout-x-${threadId}.jsonl`);
  await writeFile(nested, meta());
  const throughLink = path.join(linkedRoot, path.basename(nested));
  const reader = new CodexTranscriptReader({ sessionId, threadId, transcriptRoot: linkedRoot, transcriptPath: throughLink });
  await assert.rejects(reader.poll(), (error) => error.code === "UNSAFE_TRANSCRIPT");

  const linkPath = path.join(root, `rollout-link-${threadId}.jsonl`);
  await symlink(target, linkPath);
  const fileLinkReader = new CodexTranscriptReader({ sessionId, threadId, transcriptRoot: root, transcriptPath: linkPath });
  await assert.rejects(fileLinkReader.poll(), (error) => error.code === "UNSAFE_TRANSCRIPT");
});
