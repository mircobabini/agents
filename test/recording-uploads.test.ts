import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "rec-uploads-"));
(process.env as Record<string, string>).NODE_ENV = "test";
register("../scripts/test-ts-loader.mjs", import.meta.url);
const up = await import("../lib/recording-uploads" + ".ts");
const rules = await import("../lib/attachment-rules" + ".ts");
const { parseRange } = await import("../lib/http-range" + ".ts");

after(() => rmSync(tmp, { recursive: true, force: true }));

const body = (bytes: string) => new Response(bytes).body;

test("start requests are validated", () => {
  const ctx = { userId: 7, threadId: "t1" };
  const ok = up.parseStartRequest({ name: "screen-recording-2027.webm", type: "video/webm;codecs=vp9,opus", size: 1000, quality: "quick" }, ctx);
  assert.equal(ok.ext, "webm");
  assert.equal(ok.type, "video/webm");
  assert.equal(ok.name, "screen-recording-2027.webm");
  assert.equal(up.parseStartRequest({ name: "../../x.exe", type: "video/mp4", size: 5, quality: "hq" }, ctx).name, ".. .. x.mp4");
  const bad = (b: unknown, status: number) => assert.throws(() => up.parseStartRequest(b, ctx), (e: { status: number }) => e.status === status);
  bad({ type: "video/webm", size: 5, quality: "best" }, 400);
  bad({ type: "text/html", size: 5, quality: "quick" }, 415);
  bad({ type: "video/webm", size: 0, quality: "quick" }, 400);
  bad({ type: "video/webm", size: 1.5, quality: "quick" }, 400);
  bad({ type: "video/webm", size: rules.MAX_VIDEO_FILE_SIZE + 1, quality: "quick" }, 413);
  assert.equal(up.parseStartRequest({ type: "video/webm", size: rules.MAX_VIDEO_FILE_SIZE + 1, quality: "hq" }, ctx).quality, "hq");
  bad({ type: "video/webm", size: rules.MAX_HQ_RECORDING_SIZE + 1, quality: "hq" }, 413);
});

test("chunks append in order, a wrong offset says where to resume, and finish moves the file into place", async () => {
  const dir = join(tmp, "flow");
  mkdirSync(dir, { recursive: true });
  const meta = up.parseStartRequest({ name: "r.webm", type: "video/webm", size: 10, quality: "quick" }, { userId: 1, threadId: "t" });
  await up.startRecordingUpload(dir, "u1", meta);
  assert.deepEqual(await up.appendRecordingChunk(dir, "u1", 1, 0, body("hello")), { received: 5, size: 10 });
  await assert.rejects(up.appendRecordingChunk(dir, "u1", 1, 0, body("hello")), (e: { status: number; extra: { received: number } }) => e.status === 409 && e.extra.received === 5);
  await assert.rejects(up.appendRecordingChunk(dir, "u1", 2, 5, body("world")), (e: { status: number }) => e.status === 404, "another user can't write to it");
  await assert.rejects(up.finishRecordingUpload(dir, "u1", 1), (e: { status: number }) => e.status === 409, "incomplete");
  // Too many bytes: refused and cut back, so the same chunk can be resent.
  await assert.rejects(up.appendRecordingChunk(dir, "u1", 1, 5, body("world!!")), (e: { status: number }) => e.status === 413);
  assert.equal(statSync(join(dir, "u1.part")).size, 5);
  await up.appendRecordingChunk(dir, "u1", 1, 5, body("world"));
  const done = await up.finishRecordingUpload(dir, "u1", 1);
  assert.equal(done.storedName, "u1.webm");
  assert.equal(readFileSync(done.storagePath, "utf8"), "helloworld");
  assert.equal(existsSync(join(dir, "u1.part")), false);
  assert.equal(existsSync(join(dir, "u1.part.json")), false);
});

test("a person can have only a few uploads open at once, and aborting frees one", async () => {
  const dir = join(tmp, "limit");
  mkdirSync(dir, { recursive: true });
  const meta = up.parseStartRequest({ type: "video/webm", size: 10, quality: "hq" }, { userId: 3, threadId: "t" });
  for (const id of ["a", "b", "c"]) await up.startRecordingUpload(dir, id, meta);
  await assert.rejects(up.startRecordingUpload(dir, "d", meta), (e: { status: number }) => e.status === 429);
  await up.startRecordingUpload(dir, "x", { ...meta, userId: 4 });
  await up.abortRecordingUpload(dir, "a", 4);
  assert.equal(existsSync(join(dir, "a.part")), true, "only the uploader can abort");
  await up.abortRecordingUpload(dir, "a", 3);
  assert.equal(existsSync(join(dir, "a.part")), false);
  await up.startRecordingUpload(dir, "d", meta);
});

test("unfinished uploads older than a day are pruned", async () => {
  const root = join(tmp, "prune");
  const dir = join(root, "thread1");
  mkdirSync(dir, { recursive: true });
  const meta = up.parseStartRequest({ type: "video/webm", size: 10, quality: "quick" }, { userId: 1, threadId: "thread1", now: new Date(Date.now() - 2 * 86_400_000) });
  await up.startRecordingUpload(dir, "old", meta);
  await up.startRecordingUpload(dir, "new", { ...meta, createdAt: new Date().toISOString() });
  writeFileSync(join(dir, "keep.webm"), "x");
  assert.equal(await up.pruneStaleRecordingUploads(root), 1);
  assert.equal(existsSync(join(dir, "old.part")), false);
  assert.equal(existsSync(join(dir, "new.part")), true);
  assert.equal(existsSync(join(dir, "keep.webm")), true);
});

test("quick recordings expire after RECORDING_RETENTION_DAYS; HQ ones and 0 days never do", () => {
  const now = Date.parse("2027-01-01T00:00:00Z");
  assert.equal(up.recordingExpiresAt("quick", now, {}), "2027-01-31T00:00:00.000Z");
  assert.equal(up.recordingExpiresAt("quick", now, { RECORDING_RETENTION_DAYS: "7" }), "2027-01-08T00:00:00.000Z");
  assert.equal(up.recordingExpiresAt("quick", now, { RECORDING_RETENTION_DAYS: "0" }), undefined);
  assert.equal(up.recordingExpiresAt("quick", now, { RECORDING_RETENTION_DAYS: "junk" }), "2027-01-31T00:00:00.000Z");
  assert.equal(up.recordingExpiresAt("hq", now, {}), undefined);
});

test("byte ranges", () => {
  assert.deepEqual(parseRange("bytes=0-99", 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange("bytes=900-", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange("bytes=-100", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange("bytes=500-5000", 1000), { start: 500, end: 999 });
  assert.equal(parseRange("bytes=1000-", 1000), null);
  assert.equal(parseRange("bytes=5-1", 1000), null);
  assert.equal(parseRange("bytes=0-1,5-9", 1000), null);
  assert.equal(parseRange(null, 1000), null);
});

test("the open-upload cap counts every chat, and concurrent starts can't slip past it", async () => {
  const meta = up.parseStartRequest({ type: "video/webm", size: 10, quality: "hq" }, { userId: 9, threadId: "t" });
  const dirs = ["c1", "c2", "c3", "c4", "c5"].map((d) => { const p = join(tmp, "cap", d); mkdirSync(p, { recursive: true }); return p; });
  const results = await Promise.allSettled(dirs.map((d, i) => up.startRecordingUpload(d, `cap${i}`, meta)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason.status === 429));
  const done = await up.appendRecordingChunk(dirs[0], "cap0", 9, 0, body("0123456789"));
  assert.equal(done.received, 10);
  await up.finishRecordingUpload(dirs[0], "cap0", 9);
  await up.startRecordingUpload(dirs[3], "cap3b", meta);
});

test("an upload that goes quiet stops counting against the cap", async () => {
  const meta = up.parseStartRequest({ type: "video/webm", size: 10, quality: "hq" }, { userId: 11, threadId: "t" });
  const dir = join(tmp, "idle");
  mkdirSync(dir, { recursive: true });
  const realNow = Date.now;
  try {
    for (const id of ["i1", "i2", "i3"]) await up.startRecordingUpload(dir, id, meta);
    await assert.rejects(up.startRecordingUpload(dir, "i4", meta), (e: { status: number }) => e.status === 429);
    Date.now = () => realNow() + up.IDLE_UPLOAD_MS + 1000;
    await up.startRecordingUpload(dir, "i4", meta);
    // A quiet upload can still be resumed.
    assert.equal((await up.appendRecordingChunk(dir, "i1", 11, 0, body("abc"))).received, 3);
  } finally {
    Date.now = realNow;
  }
});
