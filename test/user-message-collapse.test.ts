// "Show more" on long user messages: which messages qualify, the per-id expanded memory, and the bubble's markup.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("../scripts/test-ts-loader.mjs", import.meta.url);

const libPath = resolve(import.meta.dirname, "../lib/user-message-collapse.ts");
const collapse = await import(pathToFileURL(libPath).href);
const { isLongUserMessage, isUserMessageExpanded, setUserMessageExpanded, resetExpandedUserMessages, sentMessageKey, USER_MESSAGE_PREVIEW_LINES, USER_MESSAGE_COLLAPSE_CHARS } = collapse;

// The component compiled to plain JS, importing the same collapse module instance.
const tmp = mkdtempSync(join(tmpdir(), "user-collapse-"));
const src = readFileSync(resolve(import.meta.dirname, "../components/collapsible-user-text.tsx"), "utf8")
  .replace('"@/lib/user-message-collapse"', JSON.stringify(pathToFileURL(libPath).href));
// Bare react imports resolved from here, since the compiled file sits outside the repo.
const js = ts.transpileModule(src, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  .replace(/from "(react(?:\/jsx-runtime)?)"/g, (_, spec: string) => `from ${JSON.stringify(import.meta.resolve(spec))}`);
writeFileSync(join(tmp, "collapsible-user-text.mjs"), js);
const { CollapsibleUserText } = await import(pathToFileURL(join(tmp, "collapsible-user-text.mjs")).href);
const render = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(CollapsibleUserText, props));

after(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => resetExpandedUserMessages());

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

test("short messages never collapse: up to the preview's lines and characters", () => {
  assert.equal(USER_MESSAGE_PREVIEW_LINES, 6);
  assert.equal(isLongUserMessage(""), false);
  assert.equal(isLongUserMessage("ok"), false);
  assert.equal(isLongUserMessage(lines(4)), false);
  assert.equal(isLongUserMessage(lines(6)), false);
  assert.equal(isLongUserMessage(`${lines(6)}\n\n\n   `), false, "trailing blank lines don't count");
  assert.equal(isLongUserMessage("x".repeat(USER_MESSAGE_COLLAPSE_CHARS)), false);
});

test("many lines or enough characters to wrap past the preview are candidates", () => {
  assert.equal(isLongUserMessage(lines(7)), true);
  assert.equal(isLongUserMessage("a\n\nb\n\nc\n\nd"), true, "blank lines are lines");
  assert.equal(isLongUserMessage("x".repeat(USER_MESSAGE_COLLAPSE_CHARS + 1)), true);
});

test("expanded state is remembered per message id and bounded", () => {
  assert.equal(isUserMessageExpanded("t1:u1"), false);
  setUserMessageExpanded("t1:u1", true);
  assert.equal(isUserMessageExpanded("t1:u1"), true);
  assert.equal(isUserMessageExpanded("t1:u2"), false);
  setUserMessageExpanded("t1:u1", false);
  assert.equal(isUserMessageExpanded("t1:u1"), false);
  setUserMessageExpanded(null, true);
  assert.equal(isUserMessageExpanded(null), false, "no id, nothing remembered");
  for (let i = 0; i < 520; i++) setUserMessageExpanded(`m${i}`, true);
  assert.equal(isUserMessageExpanded("m0"), false, "oldest dropped");
  assert.equal(isUserMessageExpanded("m519"), true);
});

test("a short message renders plain, with its line breaks and no toggle", () => {
  const html = render({ id: "t1:u1", text: "one\n\ntwo" });
  assert.match(html, /whitespace-pre-wrap break-words/);
  assert.match(html, />one\n\ntwo</);
  assert.doesNotMatch(html, /Show more|max-height/);
});

test("a long message renders collapsed with a quiet Show more button and keeps the whole text in the DOM", () => {
  const text = lines(20);
  const html = render({ id: "t1:u2", text });
  assert.match(html, /max-height:6lh/);
  assert.match(html, /overflow:hidden/);
  assert.match(html, /mask-image:linear-gradient/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, />Show more</);
  assert.match(html, /color:var\(--fg-text-muted\)/);
  assert.ok(html.includes(text), "full text is there for find-in-page and copy");
});

test("a message the reader expanded renders open with Show less after a remount", () => {
  setUserMessageExpanded("t1:u3", true);
  const html = render({ id: "t1:u3", text: lines(20) });
  assert.doesNotMatch(html, /max-height/);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, />Show less</);
  assert.match(render({ id: "t1:u4", text: lines(20) }), />Show more</, "other ids stay collapsed");
});

test("a pending bubble the reader opened hands its state to the transcript turn once", () => {
  const text = lines(20);
  const key = sentMessageKey("t1", text);
  assert.equal(key, sentMessageKey("t1", text.replace(/\n/g, "\n  ")), "whitespace differences between send and log don't matter");
  assert.notEqual(key, sentMessageKey("t2", text), "scoped to the thread");
  // The reader expands the pending bubble.
  setUserMessageExpanded("t1:pending:p1", true);
  setUserMessageExpanded(key, true);
  assert.match(render({ id: "t1:u77", receiveKey: key, text }), />Show less</, "the transcript turn opens expanded");
  assert.equal(isUserMessageExpanded(key), false, "the handoff is used up");
  assert.equal(isUserMessageExpanded("t1:u77"), true, "and now lives under the turn's id");
  assert.match(render({ id: "t1:u77", receiveKey: key, text }), />Show less</, "a remount still opens it");
  assert.match(render({ id: "t1:u99", receiveKey: key, text }), />Show more</, "the same text sent again later starts collapsed");
});

test("two identical long messages keep separate state", () => {
  const text = lines(20);
  const key = sentMessageKey("t1", text);
  setUserMessageExpanded("t1:a", true);
  assert.match(render({ id: "t1:a", receiveKey: key, text }), />Show less</);
  assert.match(render({ id: "t1:b", receiveKey: key, text }), />Show more</);
});

test("style is applied to the wrapper (queued bubbles keep the chat font settings)", () => {
  const html = render({ text: "hi", style: { fontFamily: "var(--fg-chat-font)", fontSize: "var(--fg-chat-font-size)" } });
  assert.match(html, /^<div style="font-family:var\(--fg-chat-font\);font-size:var\(--fg-chat-font-size\)">/);
});
