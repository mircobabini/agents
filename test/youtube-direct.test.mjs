import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Stub python3: `-c <probe>` succeeds; `-c <script> <videoId>` prints a canned reply per id.
const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "yt-direct-"));
const stubPython = path.join(binDir, "python-stub");
fs.writeFileSync(stubPython, `#!/usr/bin/env node
const id = process.argv[4];
const replies = {
  okvideo0001: 'warning line\\n{"ok": true, "text": "  hello transcript  "}',
  durvideo001: '{"ok": true, "text": "timed", "duration": 273.5}',
  emptytext01: '{"ok": true, "text": "   "}',
  notranscrpt: '{"ok": false, "error": "TranscriptsDisabled: subtitles are off"}',
  othererror1: '{"ok": false, "error": "KeyError: boom"}',
  garbageout1: "not json at all",
  blockedblk1: '{"ok": false, "error": "RequestBlocked: too many requests from this IP"}',
};
if (id === "crashcrash1") process.exit(1);
if (id) console.log(replies[id]);
`);
fs.chmodSync(stubPython, 0o755);
test.after(() => fs.rmSync(binDir, { recursive: true, force: true }));

// FEEDS_YOUTUBE_PYTHON is read at import time, and probe/cooldown state is per module instance.
async function loadWith(bin) {
  process.env.FEEDS_YOUTUBE_PYTHON = bin;
  const mod = await import(`../plugins/feeds/lib/youtube-direct.ts?bin=${encodeURIComponent(bin)}`);
  delete process.env.FEEDS_YOUTUBE_PYTHON;
  return mod;
}
const yt = await loadWith(stubPython);

async function codeOf(promise) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof yt.YouTubeDirectError);
    return err.code;
  }
  assert.fail("expected YouTubeDirectError");
}

test("extractYouTubeId accepts watch, youtu.be, embed and shorts URLs with an 11-char id", () => {
  assert.equal(yt.extractYouTubeId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10"), "dQw4w9WgXcQ");
  assert.equal(yt.extractYouTubeId("https://youtu.be/dQw4w9WgXcQ/extra?si=x"), "dQw4w9WgXcQ");
  assert.equal(yt.extractYouTubeId("https://www.youtube.com/embed/a_b-c_d-e_f"), "a_b-c_d-e_f");
  assert.equal(yt.extractYouTubeId("https://m.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
});

test("extractYouTubeId rejects malformed ids and non-URLs", () => {
  for (const url of [
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQX",
    "https://youtu.be/dQw4w9WgXc;",
    "https://www.youtube.com/embed/",
    "https://www.youtube.com/watch?v=dQw4w9WgX%20Q",
    "https://www.youtube.com/channel/abc",
    "not a url",
  ]) {
    assert.equal(yt.extractYouTubeId(url), null, url);
  }
});

test("a successful fetch returns the trimmed text from the last stdout line", async () => {
  assert.deepEqual(await yt.fetchTranscriptDirect("okvideo0001"), {
    text: "hello transcript",
    durationSeconds: null,
  });
});

test("a successful fetch passes through the caption end time as durationSeconds", async () => {
  assert.deepEqual(await yt.fetchTranscriptDirect("durvideo001"), { text: "timed", durationSeconds: 273.5 });
});

test("subprocess failures and bad output are FETCH_FAILED", async () => {
  assert.equal(await codeOf(yt.fetchTranscriptDirect("crashcrash1")), "FETCH_FAILED");
  assert.equal(await codeOf(yt.fetchTranscriptDirect("garbageout1")), "FETCH_FAILED");
  assert.equal(await codeOf(yt.fetchTranscriptDirect("emptytext01")), "FETCH_FAILED");
  assert.equal(await codeOf(yt.fetchTranscriptDirect("othererror1")), "FETCH_FAILED");
});

test("a video without captions is NO_TRANSCRIPT and leaves the direct path enabled", async () => {
  assert.equal(await codeOf(yt.fetchTranscriptDirect("notranscrpt")), "NO_TRANSCRIPT");
  assert.equal(await yt.directPathEnabled(), true);
});

test("FEEDS_YOUTUBE_DIRECT=off disables the path without spawning", async () => {
  process.env.FEEDS_YOUTUBE_DIRECT = "OFF";
  try {
    assert.equal(await yt.directPathEnabled(), false);
    assert.equal(await codeOf(yt.fetchTranscriptDirect("okvideo0001")), "UNAVAILABLE");
  } finally {
    delete process.env.FEEDS_YOUTUBE_DIRECT;
  }
});

test("an IP block is BLOCKED and disables the direct path until the cooldown passes", async (t) => {
  t.mock.method(console, "warn", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  assert.equal(await codeOf(yt.fetchTranscriptDirect("blockedblk1")), "BLOCKED");
  assert.equal(await yt.directPathEnabled(), false);
  assert.equal(await codeOf(yt.fetchTranscriptDirect("okvideo0001")), "UNAVAILABLE");
  t.mock.timers.tick(24 * 60 * 60 * 1000 - 1);
  assert.equal(await yt.directPathEnabled(), false);
  t.mock.timers.tick(1);
  assert.equal((await yt.fetchTranscriptDirect("okvideo0001")).text, "hello transcript");
});

test("a missing python or youtube-transcript-api makes the path UNAVAILABLE", async (t) => {
  t.mock.method(console, "warn", () => {});
  const missing = await loadWith(path.join(binDir, "no-python"));
  assert.equal(await missing.directPathEnabled(), false);
  await assert.rejects(missing.fetchTranscriptDirect("okvideo0001"), { code: "UNAVAILABLE" });
});
