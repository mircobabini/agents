import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TOOL_RECORD_HEADER,
  fakeWriteNotice,
  fakeWriteRetryPrompt,
  findUnbackedWriteClaims,
  findWriteClaims,
  formatToolRecord,
  splitMessageParts,
  successfulWritePaths,
} from "../lib/file-write-claims.ts";

// Representative model-output prose and write-claim fixtures.
const CAMPFIRE = "artifacts/sample-track-style-campfire.txt";
const FAKE_MARKER_REPLY = `[Workspace file "${CAMPFIRE}" updated]\nCampfire ska, acoustic and intimate. One acoustic guitar playing offbeat ska upstrokes, warm and woody, close-mic'd.\n\n<p>Which lyrics file you pair with each prompt is your call. Your call.</p>`;
const FAKE_MARKER_AFTER_TEXT = `<p>1245 characters — way over. Let me trim it down to under 1000.</p>\n[Workspace file "${CAMPFIRE}" updated]\nCampfire ska, acoustic and intimate.\n<p>Want me to check the other two prompts while I'm at it?</p>`;
const DONE_CODE = "<p>Done. <code>artifacts/sample-track-style-acoustic.txt</code></p>\n\n<p>Bone-dry. One acoustic guitar, fingerpicked, no reverb.</p>";
const DONE_FULL_LYRICS = "<h3>Done. Full lyrics in <code>artifacts/sample-track-lyrics.txt</code>.</h3>\n\n<p><strong>Seed:</strong> the chorus.</p>";
const SAVED_AS = "<p>Done. Saved as <code>artifacts/sample-track-lyrics-acoustic.txt</code> — separate file so the original stays clean for the full-band version.</p>";
const SAVED_TO_STRONG = "Okay — I went deep on this. Saved the full research doc to <strong>artifacts/research-notes.md</strong>, but here's the gist:";
const ARE_SAVED_IN = "<p>That keeps the substance of the argument.</p>\n\n<p>The updated lyrics are saved in <code>artifacts/sample-track-lyrics.txt</code>.</p>";
const DONE_SUMMARY = `<p>Session wrapped. Here's what we built:</p>\n<table>\n<tr><th>File</th><th>What it is</th></tr>\n<tr><td><code>sample-track-lyrics.txt</code></td><td>Clean lyrics, bracket-tagged</td></tr>\n<tr><td><code>sample-track-style-campfire.txt</code></td><td>Campfire ska — acoustic guitar, upright bass, bongos</td></tr>\n<tr><td><code>research-notes.md</code></td><td>Full research doc</td></tr>\n</table>\n<p>Five files ready to copy-paste.</p>`;
const PANE_UPDATED = "<p>Done. Artifact pane is updated — 917 characters, plain-text, ready to copy. Should be visible now.</p>";
const CHORUS_COMPARE = "<p>Good news — the chorus hasn't changed. Here's proof, side by side from the draft and the current file <code>artifacts/sample-track-lyrics.txt</code>.</p>";

const write = (path: string, toolName = "writeFile") => ({ toolName, input: { path }, output: { action: "file_write", path, content: "x" } });

test("detects the imitated workspace marker with no write", () => {
  assert.deepEqual(findUnbackedWriteClaims([{ text: FAKE_MARKER_REPLY }]), [CAMPFIRE]);
  const readOnly = [
    { toolName: "runCommand", input: { command: `wc -c ${CAMPFIRE}` }, output: { output: `1245 ${CAMPFIRE}` } },
    { toolName: "readFile", input: { path: CAMPFIRE }, output: { content: "Campfire ska" } },
  ];
  assert.deepEqual(findUnbackedWriteClaims([{ toolResults: readOnly }, { text: FAKE_MARKER_AFTER_TEXT }]), [CAMPFIRE]);
});

test("prose claims from representative replies fire when the write is missing", () => {
  assert.deepEqual(findWriteClaims(DONE_CODE), ["artifacts/sample-track-style-acoustic.txt"]);
  assert.deepEqual(findWriteClaims(DONE_FULL_LYRICS), ["artifacts/sample-track-lyrics.txt"]);
  assert.deepEqual(findWriteClaims(SAVED_AS), ["artifacts/sample-track-lyrics-acoustic.txt"]);
  assert.deepEqual(findWriteClaims(SAVED_TO_STRONG), ["artifacts/research-notes.md"]);
  assert.deepEqual(findWriteClaims(ARE_SAVED_IN), ["artifacts/sample-track-lyrics.txt"]);
  assert.deepEqual(findWriteClaims("I've updated `notes/todo.md` with the new list."), ["notes/todo.md"]);
  assert.deepEqual(findWriteClaims("artifacts/x.txt has been updated."), ["artifacts/x.txt"]);
});

test("claims backed by a matching write in the same turn don't fire", () => {
  assert.deepEqual(findUnbackedWriteClaims([{ toolResults: [write("artifacts/sample-track-style-acoustic.txt")] }, { text: DONE_CODE }]), []);
  assert.deepEqual(findUnbackedWriteClaims([{ text: ARE_SAVED_IN, toolResults: [{ toolName: "patchFile", input: { path: "artifacts/sample-track-lyrics.txt" }, output: { action: "file_patch", path: "artifacts/sample-track-lyrics.txt", operations: [{}], contentChanged: true } }] }]), []);
  assert.deepEqual(findUnbackedWriteClaims([{ text: `[Workspace file "${CAMPFIRE}" updated]`, toolResults: [{ toolName: "updateArtifact", input: { path: CAMPFIRE }, output: { action: "artifact_update", path: CAMPFIRE, content: "x" } }] }]), []);
  // Claimed basename matches a full written path.
  assert.deepEqual(findUnbackedWriteClaims([{ text: "Saved to `draft.md`.", toolResults: [write("notes/draft.md")] }]), []);
});

test("a write to a different path doesn't back the claim", () => {
  assert.deepEqual(findUnbackedWriteClaims([{ text: DONE_CODE, toolResults: [write("artifacts/other.txt")] }]), ["artifacts/sample-track-style-acoustic.txt"]);
});

test("failed or no-op writes don't count", () => {
  assert.deepEqual(successfulWritePaths([{ toolName: "writeFile", input: { path: "a.md" }, output: { error: "Error writing file: EACCES" } }]), []);
  assert.deepEqual(successfulWritePaths([{ toolName: "patchFile", input: { path: "a.md" }, output: { action: "file_patch", path: "a.md", contentChanged: false, error: "File not found: a.md" } }]), []);
  assert.deepEqual(successfulWritePaths([write("a.md", "editFile")]), ["a.md"]);
});

test("writing shell commands and generator tools back a claim; read-only shell doesn't", () => {
  const shellWrite = { toolName: "runCommand", input: { command: "node gen.mjs > artifacts/out.txt" }, output: { output: "" } };
  assert.deepEqual(findUnbackedWriteClaims([{ text: "Saved to artifacts/out.txt.", toolResults: [shellWrite] }]), []);
  const generator = { toolName: "sunoGenerate", input: { prompt: "ska" }, output: { file: "artifacts/song.mp3" } };
  assert.deepEqual(findUnbackedWriteClaims([{ text: "Done. Saved as `artifacts/song.mp3`.", toolResults: [generator] }]), []);
  const cat = { toolName: "runCommand", input: { command: "cat artifacts/out.txt" }, output: { output: "hi" } };
  assert.deepEqual(findUnbackedWriteClaims([{ text: "Saved to artifacts/out.txt.", toolResults: [cat] }]), ["artifacts/out.txt"]);
});

test("quoting or listing paths in prose is not a claim", () => {
  for (const text of [
    DONE_SUMMARY,
    PANE_UPDATED,
    CHORUS_COMPARE,
    "Want me to save it to artifacts/campfire.txt?",
    "I'll write the new version to `artifacts/campfire.txt` next.",
    "Let me pull up `artifacts/sample-track-lyrics.txt` and work both sections.",
    "Earlier I saved the lyrics to artifacts/lyrics.txt — that's still the latest.",
    "If you want, I can save that as `notes/ideas.md`.",
    "The file you saved to artifacts/upload.txt looks good.",
    "Pair this with the acoustic style prompt in artifacts/acoustic.txt and you're set.",
    "Saved to https://example.com/page.html last week? No idea.",
    "Lyrics are already saved in artifacts/sample-track-lyrics.txt.",
    "Version 2.0 is out.",
  ]) {
    assert.deepEqual(findWriteClaims(text), [], text);
  }
});

test("history records are clearly app-generated and split from assistant text", () => {
  const record = formatToolRecord({ type: "tool-writeFile", output: { action: "file_write", path: "a.md", content: "hello" } });
  assert.equal(record, "[Tool result recorded by the app: writeFile saved \"a.md\". File content follows.]\nhello");
  assert.equal(formatToolRecord({ type: "tool-patchFile", output: { action: "file_patch", path: "a.md", operations: [{}, {}] } }), "[Tool result recorded by the app: patchFile applied 2 operations to \"a.md\".]");
  assert.equal(formatToolRecord({ type: "tool-readFile", output: { content: "x" } }), null);
  const split = splitMessageParts([
    { type: "text", text: "Writing it now." },
    { type: "tool-writeFile", output: { action: "file_write", path: "a.md", content: "hello" } },
    { type: "text", text: "Done." },
  ]);
  assert.equal(split.text, "Writing it now.\nDone.");
  assert.equal(split.records.length, 1);
  assert.match(TOOL_RECORD_HEADER, /not written by the user/);
  // An assistant imitating the new record format is still caught.
  assert.deepEqual(findUnbackedWriteClaims([{ text: record! }]), ["a.md"]);
});

test("retry prompt and fallback notice name the paths", () => {
  assert.match(fakeWriteRetryPrompt([CAMPFIRE]), /You said you updated "artifacts\/sample-track-style-campfire\.txt" but no write tool ran/);
  assert.match(fakeWriteNotice(["a<b>.md"], "html"), /<code>a&lt;b&gt;\.md<\/code>/);
  assert.match(fakeWriteNotice(["a.md"], "markdown"), /No file was actually written \(`a\.md`\)\. Ask me to write it\./);
});
