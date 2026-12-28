import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { JSDOM } from "jsdom";
import type * as ReaderModule from "../plugins/feeds/lib/reader";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const reader: typeof ReaderModule = await import("../plugins/feeds/lib/reader" + ".ts");

const para = (n: number, word: string) => `<p>${Array(n).fill(word).join(" ")}.</p>`;

test("densestProseElement picks the block whose own paragraphs hold the most words", () => {
  const html = `<body>
    <article class="card">${para(30, "teaser")}</article>
    <div class="prose">${para(150, "body")}${para(150, "body")}<div>${para(100, "nested")}</div></div>
    <footer>${para(20, "subscribe")}</footer>
  </body>`;
  const doc = new JSDOM(html).window.document;
  assert.equal(reader.densestProseElement(doc)?.className, "prose");
  assert.equal(reader.densestProseElement(doc, 1000), null);
});
