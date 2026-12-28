import test from "node:test";
import assert from "node:assert/strict";
import { fetchThreadHistory, attachThreadTextFiles } from "../src/platforms/discord/helpers.js";
import { checkPdftotext } from "../src/runtime/document-extract.js";
import { minimalPdf } from "./fixtures/minimal-pdf.mjs";

function message(id, files = [], content = "") {
  return { id: String(id), content, author: { id: "200", username: "Example User" }, attachments: new Map(files.map((file, i) => [file.id || String(i), file])) };
}

function channel(messages) {
  return { messages: { fetch: async () => new Map([message(100, [], "weekly numbers below"), ...messages].map((msg) => [msg.id, msg])) } };
}

function textFile(id, name, body, extra = {}) {
  return { id, name, contentType: "text/plain", size: Buffer.byteLength(body), url: `https://files.example.test/${id}/${name}`, ...extra };
}

function stubFetch(bodies) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), auth: opts.headers?.Authorization || null, signal: opts.signal });
    if (!(String(url) in bodies)) throw new Error(`unexpected fetch ${url}`);
    const body = bodies[String(url)];
    if (body instanceof Error) throw body;
    return new Response(body, { status: 200 });
  };
  return { calls, fetchImpl };
}

async function historyFor(files, bodies, opts = {}) {
  const { calls, fetchImpl } = stubFetch(bodies);
  const history = await fetchThreadHistory(channel([message(101, files), message(102, [], "what is on row 40?")]), "999", { beforeId: "102" });
  await attachThreadTextFiles(history, { fetchImpl, ...opts });
  return { history, calls, fileEntry: history.find((entry) => entry.ts === "101") };
}

test("thread history inlines the contents of a table posted earlier in the thread", async () => {
  const rows = Array.from({ length: 60 }, (_, i) => `row-${i + 1}\tvalue ${i + 1}`).join("\n");
  const file = textFile("tsv", "numbers.tsv", rows, { contentType: "text/tab-separated-values" });
  const { fileEntry, calls } = await historyFor([file], { [file.url]: rows });
  assert.ok(fileEntry, "file-only message stays in history");
  assert.match(fileEntry.content, /numbers\.tsv/);
  assert.match(fileEntry.content, /--- Attached file: numbers\.tsv ---/);
  assert.match(fileEntry.content, /row-40\tvalue 40/);
  assert.doesNotMatch(fileEntry.content, /truncated/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].auth, null);
  assert.ok(calls[0].signal instanceof AbortSignal);
  assert.equal(calls[0].signal.aborted, false);
});

test("a file over the per-file budget is cut with an explicit marker", async () => {
  const body = "a".repeat(5000);
  const file = textFile("big", "big.log", body);
  const { fileEntry } = await historyFor([file], { [file.url]: body }, { maxFileBytes: 1000 });
  assert.match(fileEntry.content, /\[\.\.\. truncated: showing the first 1000 of 5000 bytes of big\.log \.\.\.\]/);
  assert.ok(!fileEntry.content.includes("a".repeat(1001)));
});

test("the whole-thread budget serves the newest file first", async () => {
  const older = textFile("old", "older.csv", "o".repeat(800), { contentType: "text/csv" });
  const newer = textFile("new", "newer.csv", "n".repeat(800), { contentType: "text/csv" });
  const { calls, fetchImpl } = stubFetch({ [older.url]: "o".repeat(800), [newer.url]: "n".repeat(800) });
  const history = await fetchThreadHistory(channel([message(101, [older]), message(102, [newer])]), "999");
  await attachThreadTextFiles(history, { fetchImpl, maxTotalBytes: 1000 });
  assert.ok(history.find((entry) => entry.ts === "102").content.includes("n".repeat(800)));
  assert.match(history.find((entry) => entry.ts === "101").content, /showing the first 200 of 800 bytes of older\.csv/);
  assert.deepEqual(calls.map((call) => call.url), [newer.url, older.url]);
});

test("binary, image and unreachable files are never inlined", async () => {
  const binary = textFile("bin", "dump.txt", "x");
  const broken = textFile("err", "gone.txt", "x");
  const image = textFile("img", "chart.png", "x", { contentType: "image/png" });
  const archive = textFile("zip", "bundle.zip", "x", { contentType: "application/zip" });
  const { fileEntry, calls } = await historyFor([binary, broken, image, archive], {
    [binary.url]: new Uint8Array([0x50, 0x4b, 0x00, 0x03]), [broken.url]: new Error("socket hang up"),
  });
  assert.match(fileEntry.content, /\[Attached file: dump\.txt — binary content, not inlined\]/);
  assert.match(fileEntry.content, /\[Attached file: gone\.txt — download failed: socket hang up\]/);
  assert.match(fileEntry.content, /bundle\.zip/);
  assert.doesNotMatch(fileEntry.content, /--- Attached file/);
  assert.deepEqual(calls.map((call) => call.url), [binary.url, broken.url]);
  assert.deepEqual(fileEntry.imageFiles, [{ id: "img", name: "chart.png", mimetype: "image/png", url: image.url, size: 1 }]);
});

test("a PDF posted earlier in the thread is text-extracted and inlined", { skip: !(await checkPdftotext()) && "pdftotext not installed" }, async () => {
  const pdf = minimalPdf("Quarterly plan alpha");
  const file = textFile("pdf", "plan.pdf", "x", { contentType: "application/pdf", size: pdf.length });
  const { fileEntry, calls } = await historyFor([file], { [file.url]: pdf });
  assert.match(fileEntry.content, /--- Attached PDF: plan\.pdf ---\nQuarterly plan alpha\n--- End of plan\.pdf ---/);
  assert.equal(calls.length, 1);
});

test("a file Discord reports as huge is not downloaded", async () => {
  const file = textFile("huge", "huge.csv", "x", { contentType: "text/csv", size: 50 * 1024 * 1024 });
  const { fileEntry, calls } = await historyFor([file], {});
  assert.match(fileEntry.content, /\[Attached file: huge\.csv — too large to inline\]/);
  assert.equal(calls.length, 0);
});

test("downloads stop at the per-thread file cap, newest first", async () => {
  const files = [1, 2, 3].map((n) => textFile(`cap${n}`, `part${n}.txt`, `body ${n}`));
  const { calls, fetchImpl } = stubFetch(Object.fromEntries(files.map((f, i) => [f.url, `body ${i + 1}`])));
  const history = await fetchThreadHistory(channel(files.map((f, i) => message(101 + i, [f]))), "999");
  await attachThreadTextFiles(history, { fetchImpl, maxFiles: 2 });
  assert.deepEqual(calls.map((call) => call.url), [files[2].url, files[1].url]);
  assert.match(history.find((entry) => entry.ts === "101").content, /part1\.txt — thread file limit reached/);
});

test("a file with no reported size is read only up to the per-file budget", async () => {
  const file = textFile("nosize", "stream.log", "", { size: undefined });
  let pulled = 0;
  let cancelled = false;
  const fetchImpl = async () => new Response(new ReadableStream({
    pull(controller) {
      pulled++;
      if (pulled > 1000) controller.close();
      else controller.enqueue(new TextEncoder().encode("z".repeat(1024)));
    },
    cancel() { cancelled = true; },
  }));
  const history = await fetchThreadHistory(channel([message(101, [file])]), "999");
  await attachThreadTextFiles(history, { fetchImpl, maxFileBytes: 4096 });
  assert.ok(pulled < 20, `stream read stopped early (pulled ${pulled} chunks)`);
  assert.equal(cancelled, true);
  assert.match(history.find((entry) => entry.ts === "101").content, /\[\.\.\. truncated: showing the first 4096 bytes of stream\.log \.\.\.\]/);
});

test("attachment-only messages are retained and named before text loading", async () => {
  const csv = textFile("csv", "numbers.csv", "a,b", { contentType: undefined });
  const archive = textFile("zip-only", "bundle.zip", "x", { contentType: "application/zip" });
  const history = await fetchThreadHistory(channel([message(101, [csv]), message(102, [archive])]), "999");
  const csvEntry = history.find((entry) => entry.ts === "101");
  assert.match(csvEntry.content, /\[Files attached to this message: numbers.csv \(unknown type, csv\)\]/);
  assert.deepEqual(csvEntry.textFiles, [{ id: csv.id, name: csv.name, mimetype: "", url: csv.url, size: 3 }]);
  assert.match(history.find((entry) => entry.ts === "102").content, /bundle.zip/);
  assert.deepEqual(history.find((entry) => entry.ts === "102").textFiles || [], []);
});

test("extension and MIME classification covers Discord's missing metadata", async () => {
  const inputs = [
    ["table.TSV", undefined], ["notes.markdown", "application/octet-stream"],
    ["script.PY", undefined], ["payload.bin", "APPLICATION/JSON"],
  ].map(([name, contentType], i) => textFile(String(i), name, "x", { contentType }));
  const { fileEntry, calls } = await historyFor(inputs, Object.fromEntries(inputs.map((f) => [f.url, "x"])));
  assert.deepEqual(fileEntry.textFiles.map((f) => f.name), inputs.map((f) => f.name));
  assert.equal(calls.length, inputs.length);
});

test("audio references and missing URLs retain existing media behavior", async () => {
  const audio = textFile("audio", "voice.opus", "x", { contentType: "audio/ogg" });
  const missing = textFile("missing", "missing.png", "x", { contentType: "image/png", url: undefined });
  const unnamed = { id: "unnamed", contentType: "application/octet-stream" };
  const { fileEntry, calls } = await historyFor([audio, missing, unnamed], {});
  assert.deepEqual(fileEntry.audioFiles, [{ id: audio.id, name: audio.name, mimetype: audio.contentType, url: audio.url, size: 1 }]);
  assert.deepEqual(fileEntry.imageFiles, []);
  assert.deepEqual(fileEntry.textFiles || [], []);
  assert.match(fileEntry.content, /transcribe on request with transcribe_audio using url:/);
  assert.match(fileEntry.content, /missing.png/);
  assert.match(fileEntry.content, /unnamed/);
  assert.equal(calls.length, 0);
});

test("Discord reuses successful attachment reads across turns", async () => {
  const file = textFile("cache-success", "notes.txt", "cached text");
  const { calls, fetchImpl } = stubFetch({ [file.url]: "cached text" });
  for (let turn = 0; turn < 2; turn += 1) {
    const history = await fetchThreadHistory(channel([message(101, [file])]), "999");
    await attachThreadTextFiles(history, { fetchImpl });
    assert.match(history.find((entry) => entry.ts === "101").content, /\ncached text\n/);
  }
  assert.equal(calls.length, 1);
});

test("Discord retries failed downloads on the next turn", async () => {
  const file = textFile("cache-retry", "notes.txt", "recovered text");
  let downloads = 0;
  const fetchImpl = async () => {
    downloads += 1;
    if (downloads === 1) throw new Error("expired URL");
    return new Response("recovered text");
  };
  for (let turn = 0; turn < 3; turn += 1) {
    const history = await fetchThreadHistory(channel([message(101, [file])]), "999");
    await attachThreadTextFiles(history, { fetchImpl });
    assert.match(history.find((entry) => entry.ts === "101").content, turn === 0 ? /download failed: expired URL/ : /\nrecovered text\n/);
  }
  assert.equal(downloads, 2);
});

test("Discord caches binary skips across turns", async () => {
  const file = textFile("cache-binary", "dump.txt", "x");
  const { calls, fetchImpl } = stubFetch({ [file.url]: new Uint8Array([0x50, 0x4b, 0x00, 0x03]) });
  for (let turn = 0; turn < 2; turn += 1) {
    const history = await fetchThreadHistory(channel([message(101, [file])]), "999");
    await attachThreadTextFiles(history, { fetchImpl });
    assert.match(history.find((entry) => entry.ts === "101").content, /binary content, not inlined/);
  }
  assert.equal(calls.length, 1);
});

test("Discord caches a PDF with no text layer across turns", { skip: !(await checkPdftotext()) && "pdftotext not installed" }, async () => {
  const pdf = minimalPdf("");
  const file = textFile("cache-scan", "scan.pdf", "x", { contentType: "application/pdf", size: pdf.length });
  const { calls, fetchImpl } = stubFetch({ [file.url]: pdf });
  for (let turn = 0; turn < 2; turn += 1) {
    const history = await fetchThreadHistory(channel([message(101, [file])]), "999");
    await attachThreadTextFiles(history, { fetchImpl });
    assert.match(history.find((entry) => entry.ts === "101").content, /\[Attached file: scan\.pdf — no extractable text \(scanned or image-only PDF\?\)\]/);
  }
  assert.equal(calls.length, 1);
});

test("Discord names a .pdf that serves an HTML page as not a valid PDF", async () => {
  const file = textFile("html-pdf", "terms.pdf", "x", { contentType: "application/pdf" });
  const { fileEntry } = await historyFor([file], { [file.url]: "<!doctype html><html>Sign in</html>" });
  assert.match(fileEntry.content, /\[Attached file: terms\.pdf — not a valid PDF\]/);
  assert.doesNotMatch(fileEntry.content, /Sign in/);
});

test("Discord attachment caching respects changes to the per-file budget", async () => {
  const file = textFile("cache-budget", "notes.txt", "abcdefgh");
  const { calls, fetchImpl } = stubFetch({ [file.url]: "abcdefgh" });
  for (const maxFileBytes of [2, 8]) {
    const history = await fetchThreadHistory(channel([message(101, [file])]), "999");
    await attachThreadTextFiles(history, { fetchImpl, maxFileBytes });
    assert.ok(history.find((entry) => entry.ts === "101").content.includes(`\n${"abcdefgh".slice(0, maxFileBytes)}\n`));
  }
  assert.equal(calls.length, 2);
});

test("Discord attachment cache evicts the least recently used of 100 entries", async () => {
  const files = Array.from({ length: 101 }, (_, index) => textFile(`lru-${index}`, `file-${index}.txt`, "example text"));
  const { calls, fetchImpl } = stubFetch(Object.fromEntries(files.map((file) => [file.url, "example text"])));
  const load = async (file) => {
    const history = await fetchThreadHistory(channel([message(101, [file])]), "999");
    await attachThreadTextFiles(history, { fetchImpl });
  };
  for (const file of files.slice(0, 100)) await load(file);
  await load(files[0]);
  await load(files[100]);
  assert.equal(calls.length, 101);
  await load(files[0]);
  assert.equal(calls.length, 101);
  await load(files[1]);
  assert.equal(calls.length, 102);
});

test("HTTP errors become file notes and files exactly at the budget are complete", async () => {
  const file = textFile("http", "sample.txt", "abc");
  const history = await fetchThreadHistory(channel([message(101, [file])]), "999");
  await attachThreadTextFiles(history, { fetchImpl: async () => ({ ok: false, status: 403 }) });
  assert.match(history.find((entry) => entry.ts === "101").content, /download failed: HTTP 403/);
  const { fileEntry } = await historyFor([file], { [file.url]: "abc" }, { maxFileBytes: 3 });
  assert.doesNotMatch(fileEntry.content, /truncated/);
});

test("Discord per-file and total budget slicing preserves UTF-8 boundaries", async () => {
  const file = textFile("utf8", "unicode.txt", "a€🙂z");
  const { fileEntry } = await historyFor([file], { [file.url]: "a€🙂z" }, { maxFileBytes: 7, maxTotalBytes: 2 });
  assert.match(fileEntry.content, /\na\n\[... truncated: showing the first 1 of 9 bytes/);
  assert.doesNotMatch(fileEntry.content, /�/);
});

test("thread text downloads use a 30-second timeout and turn aborts into notes", { timeout: 1000 }, async (t) => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const realTimeout = AbortSignal.timeout;
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timeouts.push(ms);
    return realTimeout(5);
  });
  const file = textFile("stalled", "stalled.txt", "x");
  const history = await fetchThreadHistory(channel([message(101, [file])]), "999");
  await attachThreadTextFiles(history, {
    fetchImpl: async (_url, { signal, headers }) => {
      assert.deepEqual(headers, {});
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  assert.deepEqual(timeouts, [30000]);
  assert.match(history.find((entry) => entry.ts === "101").content, /stalled.txt — download failed:.*timeout/i);
});
