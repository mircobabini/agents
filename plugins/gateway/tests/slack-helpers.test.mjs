import { test } from "node:test";
import assert from "node:assert/strict";
import { slackifyMarkdown, chunkSlackMessage, normalizeSlackText, stripProviderAttribution } from "../src/platforms/slack/helpers.js";
import { SLACK_CODE_OUTPUT_FIXTURES } from "./fixtures/slack-code-output.mjs";

test("slackifyMarkdown leaves an arrow in prose untouched", () => {
  const src = "Step 1 → Step 2 → done";
  assert.equal(slackifyMarkdown(src), src);
});

test("slackifyMarkdown replaces an arrow inside a fenced code block", () => {
  const out = slackifyMarkdown("before\n```\n$a → $b\n```\nafter");
  assert.ok(out.includes("$a -&gt; $b"), "arrow replaced inside fence (and > escaped for mrkdwn)");
  assert.ok(!out.includes("→"), "no arrow survives");
});

test("slackifyMarkdown replaces an arrow inside an inline code span", () => {
  const out = slackifyMarkdown("call `$foo → $bar` to see it");
  assert.ok(out.includes("`$foo -&gt; $bar`"));
});

test("slackifyMarkdown leaves inline code with straight quotes inline and unchanged", () => {
  const src = "Set the `data-label=\"x\"` attribute to enable it.";
  assert.equal(slackifyMarkdown(src), src, "no promotion to a fence, no mangling of the quotes");
});

test("slackifyMarkdown sanitizes model-emitted curly quotes, NBSP, and zero-width chars inside a fenced block", () => {
  const src = "```php\necho “get_option’s”; ​more\n```";
  const out = slackifyMarkdown(src);
  assert.ok(out.includes('echo "get_option\'s";'), "curly quotes normalized to straight");
  assert.ok(!/[“”‘’ ​]/.test(out), "no smart quote, NBSP, or zero-width char survives");
});

test("slackifyMarkdown sanitizes the same characters inside an inline code span, and it stays inline", () => {
  const out = slackifyMarkdown("run `get_option(‘foo’) now` please");
  assert.ok(out.includes("`get_option('foo') now`"), "sanitized in place, still a single-backtick span");
  assert.ok(!/[‘’ ]/.test(out), "no smart quote or NBSP survives");
  assert.equal((out.match(/```/g) || []).length, 0, "not promoted to a fence");
});

test("slackifyMarkdown leaves a curly quote in ordinary prose untouched", () => {
  const src = "Alex said “ship it” and meant it.";
  assert.equal(slackifyMarkdown(src), src, "correct typography in prose is not code, must survive");
});

test("slackifyMarkdown handles a fenced block whose body contains a fence-like string", () => {
  const src = "```js\nconst s = \"a → b ``` still counts\";\n```\ntrailer";
  // Must not throw, and must not leave any raw arrow character behind.
  const out = slackifyMarkdown(src);
  assert.equal(typeof out, "string");
  assert.ok(!out.includes("→"), "arrow replaced even with a fence-like string inside the body");
});

test("slackifyMarkdown still converts markdown outside code spans", () => {
  const out = slackifyMarkdown("**bold** and `code`");
  assert.equal(out, "*bold* and `code`");
});

test("slackifyMarkdown drops the language tag Slack would render as a code line", () => {
  const out = slackifyMarkdown("```php\n<?php\necho 1;\n```");
  assert.equal(out, "```\n&lt;?php\necho 1;\n```");
});

test("slackifyMarkdown keeps a non-tag first line inside a fence", () => {
  const out = slackifyMarkdown("```add_filter( 'x', 'y' );\n```");
  assert.equal(out, "```add_filter( 'x', 'y' );\n```");
});

test("slackifyMarkdown escapes mrkdwn entities inside code and leaves prose alone", () => {
  const out = slackifyMarkdown("a < b in prose\n```\n<!-- note --> $a && $b\n```\nand `<span>` inline");
  assert.equal(out, "a < b in prose\n```\n&lt;!-- note --&gt; $a &amp;&amp; $b\n```\nand `&lt;span&gt;` inline");
});

test("slackifyMarkdown does not double-escape entities already in code", () => {
  const out = slackifyMarkdown("```\n&lt;span&gt; &amp; &nbsp;\n```");
  assert.equal(out, "```\n&lt;span&gt; &amp; &amp;nbsp;\n```");
});

test("chunkSlackMessage moves a split out of a fenced block when the fence fits the next chunk", () => {
  const prose = "p\n".repeat(30).trim();
  const code = "```\n" + "line of code\n".repeat(10) + "```";
  const chunks = chunkSlackMessage(`${prose}\n\n${code}\n\ntail`, 120);
  for (const chunk of chunks) {
    assert.equal((chunk.match(/```/g) || []).length % 2, 0, `balanced fences in: ${chunk}`);
  }
  assert.ok(chunks.some((c) => c.startsWith("```\nline of code")), "fence starts a chunk");
});

test("chunkSlackMessage closes and reopens a fence longer than one message", () => {
  const code = "```\n" + "x".repeat(50) + "\n" + "y".repeat(50) + "\n" + "z".repeat(50) + "\n```";
  const chunks = chunkSlackMessage(code, 80);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.startsWith("```"), `chunk opens a fence: ${chunk}`);
    assert.ok(chunk.endsWith("```"), `chunk closes a fence: ${chunk}`);
    assert.ok(chunk.length <= 80 + 5, "chunk stays near the limit");
  }
  assert.equal(chunks.join("\n").match(/[xyz]/g).length, 150, "no code lost");
});

test("normalizeSlackText unwraps Slack link markup inside code spans only", () => {
  const src = "see <https://example.com/doc|the doc>\n```\n// see <https://example.com/recipe>\n$u = '<https://example.com/a|https://example.com/a>';\n```\nand `<https://example.com/x>` here";
  const out = normalizeSlackText(src);
  assert.ok(out.startsWith("see <https://example.com/doc|the doc>"), "prose link left for the prose path");
  assert.ok(out.includes("// see https://example.com/recipe"));
  assert.ok(out.includes("$u = 'https://example.com/a';"));
  assert.ok(out.includes("and `https://example.com/x` here"));
});

test("chunkSlackMessage ignores a ``` mentioned mid-sentence", () => {
  const chunks = chunkSlackMessage("Use ``` to start a fence.\n" + "p\n".repeat(100), 60);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.slice(1).every((c) => !c.includes("```")), "later chunks are not wrapped as code");
});

test("chunkSlackMessage keeps indentation on the first line of a reopened fence", () => {
  const code = "```\n" + Array.from({ length: 30 }, (_, i) => `    line ${i}`).join("\n") + "\n```";
  const chunks = chunkSlackMessage(code, 120);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks.slice(1)) assert.match(chunk, /^```\n {4}line/, chunk);
});

test("slackifyMarkdown keeps a real one-word first line that is not a language tag", () => {
  assert.equal(slackifyMarkdown("```return\nfoo();\n```"), "```return\nfoo();\n```");
  assert.equal(slackifyMarkdown("```PHP\nfoo();\n```"), "```\nfoo();\n```");
});

test("normalizeSlackText restores the typed text for a scheme-less domain in code", () => {
  const out = normalizeSlackText("```\n$d = '<http://example.com|example.com>';\n```");
  assert.ok(out.includes("$d = 'example.com';"));
});

for (const [name, input, expected] of SLACK_CODE_OUTPUT_FIXTURES) {
  test(`slackifyMarkdown code filter: ${name}`, () => {
    assert.equal(slackifyMarkdown(input), expected);
  });
}

test("slackifyMarkdown code filter leaves no unicode arrow or curly quote in any code span", () => {
  for (const [, input] of SLACK_CODE_OUTPUT_FIXTURES) {
    const out = slackifyMarkdown(input);
    const code = [...out.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)].map((m) => m[0]).join("\n");
    assert.ok(!/[→⟶➔➜⇒⟹←⟵↔⟷‘’“”]/.test(code), `code span still dirty for: ${input}`);
  }
});

test("slackifyMarkdown closes an unclosed fence so chunking sees balanced fences", () => {
  const out = slackifyMarkdown("intro\n```\nline one\nline two");
  assert.equal((out.match(/```/g) || []).length, 2);
  assert.ok(chunkSlackMessage(out).every((c) => (c.match(/```/g) || []).length % 2 === 0));
});

test("slackifyMarkdown prose call rule is linear on pathological input", () => {
  for (const src of [
    `f(${"(a".repeat(2000)} “x”`,
    `${"x".repeat(40000)} “q”`,
    `${"a->".repeat(20000)} “q”`,
    `${"a::".repeat(20000)} “q”`,
  ]) {
    const started = Date.now();
    slackifyMarkdown(src);
    assert.ok(Date.now() - started < 500);
  }
});

test("stripProviderAttribution drops Slack's Claude connector label in its italic form", () => {
  assert.equal(stripProviderAttribution("!skill run acme-license-release SLUGS=acme-user-pages _Sent using_ Claude"),
    "!skill run acme-license-release SLUGS=acme-user-pages");
});

test("stripProviderAttribution drops bold, linked, glued, and blank-line forms", () => {
  assert.equal(stripProviderAttribution("hello there\n\n*Sent using* Claude"), "hello there");
  assert.equal(stripProviderAttribution("ship it\n_Sent using <https://claude.ai|Claude>_"), "ship it");
  assert.equal(stripProviderAttribution("SLUGS=acme-user-pages*Sent using* Claude"), "SLUGS=acme-user-pages");
  assert.equal(stripProviderAttribution("_Sent using_ Claude"), "");
});

test("stripProviderAttribution leaves prose that merely mentions Claude alone", () => {
  const src = "I asked Claude to review it";
  assert.equal(stripProviderAttribution(src), src);
  const mid = "Sent using Claude was the label on his message, which annoyed him";
  assert.equal(stripProviderAttribution(mid), mid, "only a trailing attribution is stripped");
  for (const prose of [
    "That was generated by Claude.",
    "This was written by Claude",
    "This was shared with Claude",
    "Here is the draft I sent using Claude",
  ]) {
    assert.equal(stripProviderAttribution(prose), prose, `prose kept: ${prose}`);
  }
});

test("normalizeSlackText strips the connector attribution before the command parser sees it", () => {
  const BOT = "UBOT";
  const raw = `<@${BOT}> !skill run acme-license-release SLUGS=acme-user-pages _Sent using_ Claude`;
  assert.equal(normalizeSlackText(raw, { botUserId: BOT, botName: "Botley" }),
    "!skill run acme-license-release SLUGS=acme-user-pages");
});

test("slackifyMarkdown strips # from context-matched 6-digit numeric IDs without zero-width spaces", () => {
  const cases = [
    ["Conversation #104201", "Conversation 104201"],
    ["Ticket *#205109*", "Ticket *205109*"],
    ["Ticket **#205109**", "Ticket *205109*"],
    ["<https://support.example.com/conversation/104201|#104201>", "<https://support.example.com/conversation/104201|104201>"],
    ["[#104201](https://support.example.com/conversation/104201)", "<https://support.example.com/conversation/104201|104201>"],
    ["[Conversation #104201](https://support.example.com/conversation/104201)", "<https://support.example.com/conversation/104201|Conversation 104201>"],
    ["ID: #104201", "ID: 104201"],
    ["Conversations #104201 and #104202", "Conversations 104201 and 104202"],
    ["Tickets #100100, #100200, and #100300", "Tickets 100100, 100200, and 100300"],
    ["Tickets #205109 / #205110", "Tickets 205109 / 205110"],
    ["Orders #111222 & #333444", "Orders 111222 & 333444"],
    ["Tickets *#100100*, *#100200*, and *#100300*", "Tickets *100100*, *100200*, and *100300*"],
    ["Case #104201, Support #205109, No. #123456, Number #654321", "Case 104201, Support 205109, No. 123456, Number 654321"],
  ];

  for (const [input, expected] of cases) {
    const out = slackifyMarkdown(input);
    assert.equal(out, expected, `input: ${input}`);
    assert.ok(!out.includes("\u200B"), `no zero-width space for: ${input}`);
  }
});

test("slackifyMarkdown preserves hex colors, entities, channel mentions, URL fragments, 7+ digit IDs, and code spans", () => {
  const preserveCases = [
    "color: #333333",
    "use #104201 as accent",
    "&#104201;",
    "<#C0123ABC|general>",
    "https://x.com/a#123456",
    "ticket #1042015",
    "#1a2b3c",
    "ticket #1a2b3c",
    "solid #104201",
    "idea #104201",
    "Use `#100100` in CSS",
    "See `Ticket #100100` in code",
    "```\nTicket #100100\ncolor: #100100;\n```",
  ];

  for (const src of preserveCases) {
    assert.equal(slackifyMarkdown(src), src, `must preserve: ${src}`);
  }
});
