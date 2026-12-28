import test from "node:test";
import assert from "node:assert/strict";
import { adjacentFiles, selectFiles, settleFiles, FILE_HINT } from "../src/platforms/ember/companion-files.js";
import { EmberClient } from "../src/platforms/ember/client.js";
import { normalizeEmberConfig } from "../src/platforms/ember/config.js";

const ORIGIN = "https://chat.example.com";
const START = Date.parse("2026-01-01T12:00:00Z");
const attachment = (name) => ({ filename: name, path: `/files/${name}`, content_type: "text/plain" });
const message = (id, offset, { user = "u1", file = false, bot = false, text = "hello" } = {}) => ({
  id, ts: START + offset, user, plain: file ? id : text, bot_id: bot ? user : undefined, rawAttachment: file ? attachment(id) : null,
});
const names = (messages) => messages.map((m) => m.rawAttachment.filename);

test("adjacency collects before and after, sorts timestamps, and stops at text/bot boundaries", () => {
  const anchor = message("ask", 0);
  const stream = [message("stale", -5000, { file: true }), message("boundary", -4000),
    message("prior", -2000, { file: true }), anchor, message("a", 1000, { file: true }),
    message("other", 1200, { user: "u2", file: true }), message("b", 3000, { file: true }),
    message("bot", 4000, { user: "bot", bot: true }), message("late", 4500, { file: true })];
  assert.deepEqual(names(adjacentFiles(stream.reverse(), anchor)), ["prior", "a", "b"]);
  assert.deepEqual(names(adjacentFiles([message("old", -1000, { file: true }), message("bot", -500, { bot: true }), anchor], anchor)), []);
  assert.deepEqual(names(adjacentFiles([anchor, message("boundary", 1), message("next", 2, { file: true })], anchor)), []);
});

test("virtual thread-reply anchors use room timestamps with tight forward and bounded backward windows", () => {
  const anchor = message("reply", 0);
  assert.deepEqual(names(adjacentFiles([message("too-old", -300001, { file: true }), message("prior", -2000, { file: true }),
    message("after", 1000, { file: true }), message("too-late", 30001, { file: true })], anchor)), ["prior", "after"]);
  assert.deepEqual(adjacentFiles([message("file", 0, { file: true })], { ...anchor, ts: null }), []);
});

test("selection deduplicates normalized URLs, rejects off-origin files and retains newest/current files", () => {
  const files = Array.from({ length: 6 }, (_, i) => message(`${i}.txt`, i, { file: true }));
  const own = [{ ...attachment("own.txt"), url: ORIGIN + "/files/own.txt" }];
  files.push({ ...message("duplicate", 10), rawAttachment: { ...attachment("5.txt"), url: ORIGIN + "/files/5.txt" } });
  files.push({ ...message("outside", 11), rawAttachment: { url: "https://other.example.com/files/private.txt" } });
  assert.deepEqual(selectFiles(files, own, ORIGIN).map((f) => f.name), ["3.txt", "4.txt", "5.txt", "own.txt"]);
  assert.deepEqual(selectFiles(files, own, ORIGIN, 4, START - 1).map((f) => f.name), ["own.txt", "3.txt", "4.txt", "5.txt"]);
});

function fakeClock() {
  let time = 0;
  return { now: () => time, sleep: async (ms) => { time += ms; } };
}

test("settle exits ordinary chat early and extends for a hint or first companion, including +5.2s", async () => {
  for (const mode of ["ordinary", "hint", "companion"]) {
    const clock = fakeClock();
    const out = await settleFiles(async () => ({ companion: mode === "companion" && clock.now() >= 1000, files: [1000, 3300, 5200].filter((t) => clock.now() >= t) }), { ...clock, hint: mode === "hint", initialMs: 1800, maxMs: 6000, pollMs: 200 });
    assert.equal(clock.now(), mode === "ordinary" ? 1800 : 6000);
    assert.deepEqual(out.files, mode === "ordinary" ? [1000] : [1000, 3300, 5200]);
  }
});

function clientFor(read) {
  return new EmberClient({ deployment: {}, settings: normalizeEmberConfig({ enabled: true, origin: ORIGIN, webhook_secret: "synthetic-webhook-secret", bot_key: "bot-key", watch_threads: false }),
    logger: { warn() {} }, fetchImpl: async (url) => new Response(JSON.stringify(await read(new URL(url))), { headers: { "Content-Type": "application/json" } }) });
}
const wire = (m) => ({ id: m.id, created_at: new Date(m.ts).toISOString(), creator: { id: m.user, name: "Example user", role: m.bot_id ? "bot" : "member" }, body: { plain_text: m.plain }, ...(m.rawAttachment ? { attachment: m.rawAttachment } : {}) });

test("room mentions find delayed multiple uploads without requiring configured room ingestion", async () => {
  const clock = fakeClock();
  const stream = [message("ask", 0), message("one.txt", 1000, { file: true }), message("two.txt", 3300, { file: true })];
  const client = clientFor(async () => stream.filter((m) => m.ts - START <= clock.now()).map(wire));
  const result = await client.collectTurnFiles({ roomId: "r1", messageId: "ask", userId: "u1", text: "read files" }, { ...clock, initialMs: 1800, maxMs: 6000, pollMs: 200 });
  assert.equal(client.roomsReader, null);
  assert.deepEqual(result.attachments.map((f) => f.name), ["one.txt", "two.txt"]);
});

test("thread replies include starter's room files, asker's room files and new thread companions", async () => {
  const clock = fakeClock();
  const starter = message("root", -10000, { user: "u2" });
  const current = message("ask", 0);
  const thread = [starter, current, message("thread.txt", 1000, { file: true })];
  const room = [starter, message("starter.txt", -9000, { user: "u2", file: true }), message("boundary", -5000), message("room.txt", -1000, { file: true }), message("other.txt", -500, { user: "u3", file: true })];
  const client = clientFor(async (url) => (url.searchParams.has("thread") ? thread : room).filter((m) => m.ts - START <= clock.now()).map(wire));
  const result = await client.collectTurnFiles({ roomId: "r1", messageId: "ask", threadParentId: "root", userId: "u1", text: "read file" }, { ...clock, maxMs: 1200, pollMs: 200 });
  assert.deepEqual(result.attachments.map((f) => f.name), ["starter.txt", "room.txt", "thread.txt"]);
});

test("thread files separated by human text or a bot reply stay out", async () => {
  const stream = [message("root", -6000), message("old.txt", -5000, { file: true }), message("done", -4000, { user: "bot", bot: true }), message("older.txt", -3000, { file: true }), message("boundary", -2000), message("ask", 0)];
  const client = clientFor(async (url) => url.searchParams.has("thread") ? stream.map(wire) : []);
  const result = await client.collectTurnFiles({ roomId: "r1", messageId: "ask", threadParentId: "root", userId: "u1", text: "hello" }, { initialMs: 0, maxMs: 0 });
  assert.deepEqual(result.attachments, []);
});

test("an older starter's room companions are read around its cursor when outside the latest page", async () => {
  const starter = message("root", -120000);
  const current = message("ask", 0);
  const cursors = [];
  const client = clientFor(async (url) => {
    if (url.searchParams.has("thread")) return [starter, current].map(wire);
    if (url.searchParams.has("before")) { cursors.push("before"); return []; }
    if (url.searchParams.has("after")) { cursors.push("after"); return [message("starter.txt", -119000, { file: true }), message("boundary", -118000)].map(wire); }
    return [message("recent boundary", -1000)].map(wire);
  });
  const result = await client.collectTurnFiles({ roomId: "r1", messageId: "ask", threadParentId: "root", userId: "u1", text: "hello" }, { initialMs: 0, maxMs: 0 });
  assert.deepEqual(cursors.sort(), ["after", "before"]);
  assert.deepEqual(result.attachments.map((f) => f.name), ["starter.txt"]);
});

test("file_settle_initial_ms and file_settle_max_ms honor 0 and still default when unset or invalid", () => {
  const base = { enabled: true, origin: ORIGIN, webhook_secret: "synthetic-webhook-secret" };
  const zero = normalizeEmberConfig({ ...base, file_settle_initial_ms: 0, file_settle_max_ms: "0" });
  assert.equal(zero.fileSettleInitialMs, 0);
  assert.equal(zero.fileSettleMaxMs, 0);
  const defaults = normalizeEmberConfig(base);
  assert.equal(defaults.fileSettleInitialMs, 1800);
  assert.equal(defaults.fileSettleMaxMs, 6000);
  for (const bad of [-1, "abc", null, ""]) {
    const out = normalizeEmberConfig({ ...base, file_settle_initial_ms: bad, file_settle_max_ms: bad });
    assert.equal(out.fileSettleInitialMs, 1800, String(bad));
    assert.equal(out.fileSettleMaxMs, 6000, String(bad));
  }
  assert.equal(normalizeEmberConfig({ ...base, file_settle_max_ms: 99999 }).fileSettleMaxMs, 6000);
});

test("FILE_HINT matches real file references and not docs links or billing cards", () => {
  for (const text of ["use this card", "attached pdf", "uploaded a file", "see screenshot", "here is the spreadsheet", "my slide deck", "read this document", "budget.xlsx", "q3.pptx"]) {
    assert.ok(FILE_HINT.test(text), text);
  }
  for (const text of ["check the docs", "credit card failed", "does the brain work", "how do I find my membership level", "review the profile page"]) {
    assert.equal(FILE_HINT.test(text), false, text);
  }
});

test("a hint-free message with an already-aged anchor does not wait out the settle window", async () => {
  const NOW = START + 60_000;
  let time = NOW;
  const opts = { now: () => time, sleep: async (ms) => { time += ms; }, initialMs: 1800, maxMs: 6000, pollMs: 200 };
  let reads = 0;
  await settleFiles(async () => { reads += 1; return { files: [], companion: false, anchorTs: NOW - 10_000 }; }, opts);
  assert.equal(reads, 1);
  assert.equal(time, NOW);
  // A hinted turn is bounded by the same age: the 6s window is already spent.
  await settleFiles(async () => ({ files: [], companion: false, anchorTs: NOW - 7000 }), { ...opts, hint: true });
  assert.equal(time, NOW);
  // A partly aged anchor only waits for what is left of the window.
  const partlyAged = time - 1000;
  await settleFiles(async () => ({ files: [], companion: false, anchorTs: partlyAged }), opts);
  assert.equal(time, NOW + 800);
  // An anchor in the future (clock skew) falls back to the local clock.
  const before = time;
  await settleFiles(async () => ({ files: [], companion: false, anchorTs: time + 60_000 }), opts);
  assert.equal(time, before + 1800);
});

test("settling polls a starter outside the latest room page once, not every poll", async () => {
  const clock = fakeClock();
  const starter = message("root", -120000);
  const current = message("ask", 0);
  const hits = { before: 0, after: 0, room: 0 };
  const client = clientFor(async (url) => {
    if (url.searchParams.has("thread")) return [starter, current].map(wire);
    if (url.searchParams.has("before")) { hits.before += 1; return []; }
    if (url.searchParams.has("after")) { hits.after += 1; return [message("starter.txt", -119000, { file: true })].map(wire); }
    hits.room += 1;
    return [message("recent boundary", -1000)].map(wire);
  });
  const result = await client.collectTurnFiles({ roomId: "r1", messageId: "ask", threadParentId: "root", userId: "u1", text: "hello" }, { ...clock, initialMs: 1800, maxMs: 6000, pollMs: 200 });
  assert.ok(hits.room > 3, `room polled ${hits.room}`);
  assert.deepEqual([hits.before, hits.after], [1, 1]);
  assert.deepEqual(result.attachments.map((f) => f.name), ["starter.txt"]);
});
