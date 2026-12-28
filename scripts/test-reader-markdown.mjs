#!/usr/bin/env node

import assert from "node:assert/strict";
import { register } from "node:module";

register("./test-ts-loader.mjs", import.meta.url);

const { extractReadableArticleMarkdown } = await import(
  "../plugins/feeds/lib/reader.ts"
);

const markdown = extractReadableArticleMarkdown(
  {
    content: `
      <h1>Primary heading</h1>
      <h4>Minor heading</h4>
      <p>Read <a href="/docs/start">the guide</a>.</p>
      <ul><li>First item</li></ul>
      <p><strong><a href="details">Important details</a></strong></p>
      <p><a href="#section">Jump locally</a></p>
    `,
    textContent: "Fallback text",
  },
  "https://example.com/articles/post",
);

assert.match(markdown, /^## Primary heading/m);
assert.match(markdown, /^### Minor heading/m);
assert.match(markdown, /\[the guide\]\(https:\/\/example\.com\/docs\/start\)/);
assert.match(markdown, /^- First item/m);
assert.match(
  markdown,
  /\*\*\[Important details\]\(https:\/\/example\.com\/articles\/details\)\*\*/,
);
assert.match(markdown, /^Jump locally$/m);
assert.doesNotMatch(markdown, /\]\(#section\)/);

// Inline wrappers keep their edge whitespace outside the markers.
const spacing = extractReadableArticleMarkdown(
  {
    content: `
      <p>Read <a href="/one">the first link </a>then keep going.</p>
      <p><span>The </span><a href="/two"><span>second page</span></a><span> is short.</span></p>
      <p>From<span> </span><a href="/three">a span gap</a><span> </span>to here.</p>
      <p>Very<strong> bold </strong>and<em> leaning</em>, plus<code> x()</code>.</p>
      <p>A link at the end: <a href="/four"> trailing </a></p>
      <p>Possessive <a href="/five">Botley</a>'s house and (<a href="/six">aside</a>).</p>
    `,
    textContent: "Fallback text",
  },
  "https://example.com/articles/post",
);

assert.match(spacing, /^Read \[the first link\]\(https:\/\/example\.com\/one\) then keep going\.$/m);
assert.match(spacing, /^The \[second page\]\(https:\/\/example\.com\/two\) is short\.$/m);
assert.match(spacing, /^From \[a span gap\]\(https:\/\/example\.com\/three\) to here\.$/m);
assert.match(spacing, /^Very \*\*bold\*\* and \*leaning\*, plus `x\(\)`\.$/m);
assert.match(spacing, /^A link at the end: \[trailing\]\(https:\/\/example\.com\/four\)$/m);
assert.match(
  spacing,
  /^Possessive \[Botley\]\(https:\/\/example\.com\/five\)'s house and \(\[aside\]\(https:\/\/example\.com\/six\)\)\.$/m,
);
assert.doesNotMatch(spacing, /[A-Za-z0-9]\[[^\]]+\]\(/);
assert.doesNotMatch(spacing, /\]\([^)\s]+\)[A-Za-z0-9]/);

// Parens in URLs are percent-encoded so the destination stays one token.
const parens = extractReadableArticleMarkdown(
  {
    content: `
      <p>See <a href="https://wiki.example.org/wiki/Acme_(company)">Acme</a> for more.</p>
      <p><img alt="Logo" src="https://cdn.example.org/logo_(small).png"></p>
    `,
    textContent: "Fallback text",
  },
  "https://example.com/articles/post",
);

assert.match(parens, /\[Acme\]\(https:\/\/wiki\.example\.org\/wiki\/Acme_%28company%29\) for more\./);
assert.match(parens, /!\[Logo\]\(https:\/\/cdn\.example\.org\/logo_%28small%29\.png\)/);

console.log("reader markdown tests passed");
