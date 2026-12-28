import test from "node:test";
import assert from "node:assert/strict";
import {
  attachThreadTextFiles,
  decodeTextSlice,
  isThreadTextFile,
  readBodyPrefix,
  SLACK_TEXT_FILETYPES,
  TEXT_MIMETYPE_PREFIXES,
  TEXT_EXTENSIONS,
} from "../src/runtime/thread-attachments.js";

import { isTextFile } from "../src/runtime/file-intake.js";

function file(name, text = "body") {
  return { id: name, name, text };
}

function loader(calls) {
  return async (file, options) => {
    calls.push({ name: file.name, ...options });
    return { text: file.text, complete: true, totalBytes: Buffer.byteLength(file.text) };
  };
}

test("shared engine prioritizes newest messages and keeps each message's file order", async () => {
  const calls = [];
  const history = [
    { content: "older", textFiles: [file("old.txt", "oooo")] },
    { content: "newer", textFiles: [file("a.txt", "aaaa"), file("b.txt", "bbbb")] },
  ];
  assert.equal(await attachThreadTextFiles(history, { loadFile: loader(calls), maxTotalBytes: 10, maxFileBytes: 5 }), history);
  assert.deepEqual(calls.map((call) => call.name), ["a.txt", "b.txt", "old.txt"]);
  assert.ok(calls.every((call) => call.maxFileBytes === 5));
  assert.match(history[0].content, /showing the first 2 of 4 bytes of old.txt/);
  assert.ok(history[1].content.startsWith("newer\n\n"));
  assert.ok(history[1].content.indexOf("--- Attached file: a.txt") < history[1].content.indexOf("--- Attached file: b.txt"));
});

test("exhausted thread budgets name older files without loading them", async () => {
  const calls = [];
  const history = [{ textFiles: [file("old.txt")] }, { textFiles: [file("new.txt")] }];
  await attachThreadTextFiles(history, { loadFile: loader(calls), maxTotalBytes: 4 });
  assert.deepEqual(calls.map((call) => call.name), ["new.txt"]);
  assert.equal(history[0].content, "[Attached file: old.txt — thread file budget exhausted, content not inlined]");
});

test("zero budgets never call the loader", async () => {
  const calls = [];
  for (const opts of [{ maxTotalBytes: 0 }, { maxFileBytes: 10, maxFiles: 0 }]) {
    const history = [{ textFiles: [file("unread.txt")] }];
    await attachThreadTextFiles(history, { loadFile: loader(calls), ...opts });
    assert.match(history[0].content, /content not inlined/);
  }
  assert.deepEqual(calls, []);
});

test("file limit counts skipped files but skipped files spend no text budget", async () => {
  const calls = [];
  const history = [{ textFiles: [file("bad.txt"), file("good.txt"), file("capped.txt")] }];
  await attachThreadTextFiles(history, {
    maxTotalBytes: 4,
    maxFiles: 2,
    loadFile: async (file) => {
      calls.push(file.name);
      return file.name === "bad.txt" ? { skipped: "download failed: offline" } : { text: "abc", complete: true, totalBytes: 3 };
    },
  });
  assert.deepEqual(calls, ["bad.txt", "good.txt"]);
  assert.match(history[0].content, /bad.txt — download failed: offline/);
  assert.match(history[0].content, /\nabc\n/);
  assert.match(history[0].content, /capped.txt — thread file limit reached/);
});

test("default budgets allow eight downloads", async () => {
  const calls = [];
  const history = [{ textFiles: Array.from({ length: 9 }, (_, i) => file(`${i}.txt`)) }];
  await attachThreadTextFiles(history, { loadFile: loader(calls) });
  assert.equal(calls.length, 8);
  assert.ok(calls.every((call) => call.maxFileBytes === 64 * 1024));
  assert.match(history[0].content, /8.txt — thread file limit reached/);
});

test("default total budget is 128 KiB", async () => {
  const calls = [];
  const history = [{ textFiles: [file("a.txt", "a".repeat(64 * 1024)), file("b.txt", "b".repeat(64 * 1024)), file("c.txt")] }];
  await attachThreadTextFiles(history, { loadFile: loader(calls) });
  assert.equal(calls.length, 2);
  assert.match(history[0].content, /c.txt — thread file budget exhausted/);
});

test("truncation notes use known totals and omit unknown totals", async () => {
  const history = [{ textFiles: [file("known.txt"), file("unknown.txt")] }];
  await attachThreadTextFiles(history, {
    loadFile: async (file) => ({ text: "abc", complete: false, totalBytes: file.name === "known.txt" ? 100 : null }),
  });
  assert.match(history[0].content, /showing the first 3 of 100 bytes of known.txt/);
  assert.match(history[0].content, /showing the first 3 bytes of unknown.txt/);
});

test("UTF-8 slicing drops incomplete sequences and preserves complete replacement characters", () => {
  const bytes = Buffer.from("a€🙂z");
  assert.equal(decodeTextSlice(bytes, 2), "a");
  assert.equal(decodeTextSlice(bytes, 4), "a€");
  assert.equal(decodeTextSlice(bytes, 7), "a€");
  assert.equal(decodeTextSlice(bytes, 8), "a€🙂");
  const replacement = Buffer.from("ok ��");
  assert.equal(decodeTextSlice(replacement, replacement.length), "ok ��");
});

test("total budget counts UTF-8 bytes and never leaves a partial character", async () => {
  const history = [{ textFiles: [file("unicode.txt", "a€🙂z")] }];
  await attachThreadTextFiles(history, { loadFile: loader([]), maxTotalBytes: 6 });
  assert.equal(history[0].content, "--- Attached file: unicode.txt ---\na€\n[... truncated: showing the first 4 of 9 bytes of unicode.txt ...]\n--- End of unicode.txt ---");
});

test("history with no text files is unchanged", async () => {
  const history = [{ content: "plain" }];
  assert.equal(await attachThreadTextFiles(history), history);
  assert.equal(await attachThreadTextFiles(null), null);
  assert.deepEqual(history, [{ content: "plain" }]);
});

test("classification preserves MIME, extension and platform filetype checks", () => {
  for (const input of [
    { mimetype: "TEXT/CSV" }, { mimetype: "application/json; charset=utf-8" },
    { name: "script.PY" }, { name: "settings.toml" }, { filetype: "TSV" },
  ]) assert.equal(isThreadTextFile(input), true);
  for (const input of [{ name: "report.pdf" }, { mimetype: "image/png" }, {}]) {
    assert.equal(isThreadTextFile(input), false);
  }
});

test("Discord accepts PHP and JavaScript extensions while Slack uses its narrow set", () => {
  const slackOptions = { extensions: SLACK_TEXT_FILETYPES, mimetypePrefixes: [], filetypes: SLACK_TEXT_FILETYPES };
  for (const file of [{ name: "script.php", filetype: "php", mimetype: "text/x-php" }, { name: "script.js", filetype: "javascript", mimetype: "application/javascript" }]) {
    assert.equal(isThreadTextFile(file), true);
    assert.equal(isThreadTextFile(file, slackOptions), false);
  }
  assert.equal(isThreadTextFile({ name: "report.tsv" }, slackOptions), true);
  assert.equal(isThreadTextFile({ filetype: "MARKDOWN" }, slackOptions), true);
  assert.equal(isThreadTextFile({ name: "report.txt", mimetype: "text/plain" }, slackOptions), true);
  assert.equal(isThreadTextFile({ mimetype: "text/plain" }, { extensions: new Set(), mimetypePrefixes: [], filetypes: new Set() }), false);
});

test("Slack and Discord history both inline PHP files; Slack also honors its filetype list", async () => {
  const { fetchThreadHistory: slackHistory } = await import("../src/platforms/slack/helpers.js");
  const { fetchThreadHistory: discordHistory } = await import("../src/platforms/discord/helpers.js");
  const attachment = { id: "file-1", name: "script.php", filetype: "php", mimetype: "text/x-php", url_private_download: "https://files.example.com/script.php" };
  const slackClient = {
    conversations: { async replies() { return { messages: [{ ts: "1", user: "human", files: [attachment] }] }; } },
    users: { async info() { return { user: { real_name: "Example User" } }; } },
  };
  const slack = await slackHistory(slackClient, { channel: "general", thread_ts: "1", ts: "2" }, "bot");
  assert.equal(slack[0].textFiles[0].name, "script.php");
  const slackOnly = await slackHistory({ ...slackClient, conversations: { async replies() { return { messages: [{ ts: "1", user: "human", files: [{ ...attachment, name: "notes", filetype: "markdown", mimetype: "application/octet-stream" }] }] }; } } }, { channel: "general", thread_ts: "1", ts: "2" }, "bot");
  assert.equal(slackOnly[0].textFiles[0].name, "notes");
  const discordChannel = { messages: { async fetch() {
    return new Map([["1", { id: "1", author: { id: "human", username: "Example User" }, attachments: new Map([["file-1", { ...attachment, url: attachment.url_private_download }]]) }]]);
  } } };
  const discord = await discordHistory(discordChannel, "bot");
  assert.equal(discord[0].textFiles[0].name, "script.php");
});

test("stream reader stops after the chunk crossing the limit and cancels", async () => {
  let cancelled = false;
  let pulls = 0;
  const res = new Response(new ReadableStream({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(4).fill(65));
    },
    cancel() { cancelled = true; },
  }));
  const result = await readBodyPrefix(res, 5);
  assert.equal(result.raw.toString(), "AAAAA");
  assert.equal(result.complete, false);
  assert.equal(result.bytesSeen, 8);
  assert.equal(cancelled, true);
  assert.ok(pulls < 5);
});

test("stream reader reports complete bodies and refuses non-streamable responses", async () => {
  const result = await readBodyPrefix(new Response("abc"), 3);
  assert.equal(result.raw.toString(), "abc");
  assert.equal(result.complete, true);
  assert.equal(result.bytesSeen, 3);
  let buffered = false;
  await assert.rejects(readBodyPrefix({ body: null, arrayBuffer() { buffered = true; } }, 3), /not streamable/);
  assert.equal(buffered, false);
});


test("Slack file detection recognizes every shared text MIME type and extension", () => {
  for (const mimetype of TEXT_MIMETYPE_PREFIXES) {
    assert.equal(isTextFile({ name: "example.bin", mimetype: `${mimetype}; charset=utf-8` }), true, mimetype);
  }
  for (const extension of TEXT_EXTENSIONS) {
    assert.equal(isTextFile({ name: `example.${extension.toUpperCase()}`, mimetype: "application/octet-stream" }), true, extension);
  }
  assert.equal(isTextFile({ name: "example.bin", mimetype: "application/octet-stream" }), false);
});
