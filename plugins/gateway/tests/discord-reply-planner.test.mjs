import { test } from "node:test";
import assert from "node:assert/strict";
import { planDiscordReply } from "../src/platforms/discord/reply-planner.js";
import { extractMarkdownSegments, parseTableRow } from "../src/runtime/markdown-tables.js";

function table(header, rows) {
  const row = (cells) => `| ${cells.join(" | ")} |`;
  return [row(header), row(header.map(() => "---")), ...rows.map(row)].join("\n");
}

function assertMessages(messages, limit = 1900) {
  for (const message of messages) {
    assert.ok(message.length <= limit, `${message.length} exceeds ${limit}`);
    assert.equal((message.match(/^\s*```/gm) || []).length % 2, 0, "each message has complete fences");
  }
}

for (const marker of ["~~~", "````"]) {
  for (const length of [20, 1000]) {
    test(`${marker} markdown blocks containing literal backtick fences stay balanced (${length})`, () => {
      const body = `Example:\n\`\`\`js\nx()\n\`\`\`\n${"x".repeat(length)}`;
      const messages = planDiscordReply(`${marker}markdown\n${body}\n${marker}`, { limit: 100 });
      assert.equal(messages.length > 1, length > 100);
      const blocks = [];
      for (const message of messages) {
        assert.ok(message.length <= 100);
        assert.ok(message.startsWith("````markdown\n"));
        assert.ok(message.endsWith("\n````"));
        assert.equal((message.match(/^````/gm) || []).length, 2);
        const segments = extractMarkdownSegments(message);
        assert.equal(segments.length, 1);
        assert.equal(segments[0].type, "code");
        assert.equal(segments[0].closed, true);
        blocks.push(segments[0].content);
      }
      assert.equal(blocks.join(""), body);
    });
  }
}

for (const length of [20, 1000]) {
  test(`tilde code fences render as backticks (${length})`, () => {
    const body = "x".repeat(length);
    const messages = planDiscordReply(`~~~js\n${body}\n~~~`, { limit: 100 });
    assertMessages(messages, 100);
    assert.equal(messages.length > 1, length > 100);
    for (const message of messages) {
      assert.ok(message.startsWith("```js\n"));
      assert.ok(message.endsWith("\n```"));
      assert.doesNotMatch(message, /~/);
    }
    assert.equal(messages.map((message) => extractMarkdownSegments(message)[0].content).join(""), body);
  });
}

test("adjacent prose and code segments are paragraph-separated", () => {
  assert.deepEqual(planDiscordReply("before\n```js\nx\n```\nafter"), ["before\n\n```js\nx\n```\n\nafter"]);
});

test("prose splits at paragraph and line boundaries without outer blank lines", () => {
  const body = `${"a".repeat(70)}\n\n${"b".repeat(70)}\n${"c".repeat(70)}`;
  const messages = planDiscordReply(body, { limit: 100 });
  assertMessages(messages, 100);
  assert.deepEqual(messages, ["a".repeat(70), "b".repeat(70), "c".repeat(70)]);
});

test("whitespace gaps between Discord tables produce no extra message and preserve nesting", () => {
  const markdown = table(["A", "B"], [["1", "2"]]);
  assert.deepEqual(planDiscordReply(`${markdown}\n \t \n${markdown}`, { limit: 46 }),
    planDiscordReply(`${markdown}\n\n${markdown}`, { limit: 46 }));
  assert.equal(planDiscordReply(`${markdown}\n \t \n${markdown}`, { limit: 46 }).length, 2);
  assert.deepEqual(planDiscordReply("\n\n  - nested\n    - child\n\n"), ["  - nested\n    - child"]);
});

test("planner drops whitespace-only chunks and trims outer newlines without trimming indentation", () => {
  assert.deepEqual(planDiscordReply("a".repeat(46), { limit: 46, footers: [`${" ".repeat(92)}\n\n  - nested\n\n`] }),
    ["a".repeat(46), "  - nested"]);
  assert.deepEqual(planDiscordReply("body", { footers: ["\n\n"] }), ["body"]);
  assert.deepEqual(planDiscordReply(""), [""]);
  assert.deepEqual(planDiscordReply(" \t\n\n"), [""]);
});

test("long code blocks close and reopen with the same language", () => {
  const lines = Array.from({ length: 120 }, (_, i) => `const value${i} = ${i};`);
  const messages = planDiscordReply(`before\n\n\`\`\`js\n${lines.join("\n")}\n\`\`\`\n\nafter`, { limit: 300 });
  assertMessages(messages, 300);
  const blocks = messages.flatMap((message) => extractMarkdownSegments(message).filter((segment) => segment.type === "code"));
  assert.ok(blocks.length > 1);
  for (const block of blocks) assert.equal(block.opening, "```js");
  const delivered = blocks.flatMap((block) => block.content.split("\n")).filter(Boolean);
  assert.deepEqual(delivered, lines);
  assert.ok(messages[0].includes("before"));
  assert.ok(messages.at(-1).includes("after"));
});

test("a 120-row table delivers every row and repeats headers", () => {
  const rows = Array.from({ length: 120 }, (_, i) => [`item-${String(i + 1).padStart(3, "0")}`, `value-${i + 1}`]);
  const messages = planDiscordReply(table(["Item", "Value"], rows));
  assertMessages(messages);
  assert.ok(messages.length > 1);
  for (const message of messages) assert.match(message, /Item\s*\| Value/);
  const delivered = messages.join("\n").match(/item-\d{3}/g);
  assert.deepEqual(delivered, rows.map((row) => row[0]));
});

test("12 columns split into groups with the key repeated and every cell delivered", () => {
  const header = ["Key", ...Array.from({ length: 11 }, (_, i) => `Col${i + 1}`)];
  const row = ["key-01", ...Array.from({ length: 11 }, (_, i) => `cell${i + 1}`)];
  const messages = planDiscordReply(table(header, [row]), { limit: 250 });
  assertMessages(messages, 250);
  const blocks = messages.flatMap((message) => extractMarkdownSegments(message).filter((segment) => segment.type === "code"));
  assert.ok(blocks.length > 1);
  for (const block of blocks) {
    assert.match(block.content, /^\| Key/);
    assert.ok(block.content.includes("key-01"));
    for (const line of block.content.split("\n")) assert.ok(line.length <= 60);
  }
  for (const value of row) assert.ok(messages.join("\n").includes(value), value);
});

test("escaped pipes and pipes inside single or multiple backtick spans stay in cells", () => {
  const source = "| a\\|b | `c|d` | ``e`|f`` |";
  assert.deepEqual(parseTableRow(source), ["a\\|b", "`c|d`", "``e`|f``"]);
  assert.deepEqual(parseTableRow("| `a``|b` | c |"), ["`a``|b`", "c"]);
  const markdown = ["| A | B | C |", "| --- | --- | --- |", source].join("\n");
  const segments = extractMarkdownSegments(markdown);
  assert.equal(segments[0].rows[0].length, 3);
  const messages = planDiscordReply(markdown);
  assertMessages(messages);
  for (const value of ["a|b", "c|d", "e|f"]) assert.ok(messages.join("\n").includes(value));
});

test("already fenced tables remain byte-identical", () => {
  const markdown = `\`\`\`md\n${table(["A", "B"], [["one", "two"]])}\n\`\`\``;
  assert.deepEqual(planDiscordReply(markdown), [markdown]);
});

test("text after a fence keeps nested list indentation", () => {
  const markdown = "- parent item\n\n```text\nexample\n```\n\n  - nested item";
  assert.deepEqual(planDiscordReply(markdown), [markdown]);
});

test("a fenced table before a matching unfenced table is only formatted once", () => {
  const markdown = table(["A", "B"], [["one", "two"]]);
  const fenced = `\`\`\`md\n${markdown}\n\`\`\``;
  const output = planDiscordReply(`${fenced}\n\n${markdown}`).join("\n\n");
  assert.ok(output.startsWith(fenced));
  assert.equal((output.match(/^```/gm) || []).length, 4);
});

test("1900-character body and footers are complete, with footers on the last message", () => {
  const body = "a".repeat(1900);
  const footers = ["-# Tools: Read File", "-# Model: example-model • Tier: standard"];
  const messages = planDiscordReply(body, { footers });
  assertMessages(messages);
  assert.equal(messages[0], body);
  assert.equal(messages.at(-1), footers.join("\n"));
  assert.equal(messages.join("\n\n"), `${body}\n\n${footers.join("\n")}`);
});

test("footers share the final body message when they fit and stay outside code", () => {
  const footers = ["-# Model: example"];
  assert.deepEqual(planDiscordReply("body", { footers }), ["body\n\n-# Model: example"]);
  const messages = planDiscordReply("```js\nx()", { footers });
  assertMessages(messages);
  assert.ok(messages.at(-1).endsWith("```\n\n-# Model: example"));
});

test("empty input matches the chunker contract", () => {
  assert.deepEqual(planDiscordReply(""), [""]);
  assert.deepEqual(planDiscordReply(null), [""]);
});

test("multiple tables in one reply all render", () => {
  const markdown = ["Intro", table(["A", "B"], [["first", "one"]]), "Middle", table(["C", "D"], [["second", "two"]]), "End"].join("\n\n");
  const messages = planDiscordReply(markdown);
  assertMessages(messages);
  const segments = messages.flatMap(extractMarkdownSegments);
  assert.equal(segments.filter((segment) => segment.type === "code").length, 2);
  for (const value of ["Intro", "Middle", "End", "first", "second"]) assert.ok(messages.join("\n").includes(value));
});

test("table columns align and long cell values wrap without losing their tail", () => {
  const value = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const markdown = ["| Key | Value |", "| --- | ---: |", `| a | ${value} |`, "| longer | 9 |"].join("\n");
  const messages = planDiscordReply(markdown, { limit: 120 });
  assertMessages(messages, 120);
  const blocks = messages.flatMap((message) => extractMarkdownSegments(message).filter((segment) => segment.type === "code"));
  const lines = blocks.flatMap((block) => block.content.split("\n").slice(2));
  const content = lines.map((line) => line.split("|")[2].trim()).filter((cell) => cell !== "9").join("");
  assert.equal(content, value);
  for (const block of blocks) {
    const positions = block.content.split("\n").map((line) => line.indexOf("|", 1));
    assert.ok(positions.every((position) => position === positions[0]));
  }
});

test("tilde and longer backtick fences normalize to backticks and keep their language", () => {
  for (const marker of ["~~~", "````"]) {
    const messages = planDiscordReply(`${marker}text\n${"x".repeat(900)}\n${marker}`, { limit: 100 });
    for (const message of messages) {
      assert.ok(message.length <= 100);
      assert.ok(message.startsWith("```text\n"));
      assert.ok(message.endsWith("```"));
    }
  }
});

test("small message budgets and unicode cells still fit every message", () => {
  const markdown = table(["Key", "Value"], [["😀😀😀", "😀😀😀"], ["a", "b"]]);
  for (const limit of [46, 60, 100]) {
    const messages = planDiscordReply(markdown, { limit });
    assertMessages(messages, limit);
    assert.equal(messages.join("\n").match(/😀/gu).length, 6);
  }
});

test("a long already-fenced table keeps all rows and complete fences", () => {
  const rows = Array.from({ length: 120 }, (_, i) => [`item-${i}`, `value-${i}`]);
  const messages = planDiscordReply(`\`\`\`md\n${table(["Item", "Value"], rows)}\n\`\`\``);
  assertMessages(messages);
  assert.ok(messages.length > 1);
  assert.equal(messages.join("\n").match(/item-\d+/g).length, 120);
  for (const message of messages) assert.ok(message.startsWith("```md\n"));
});

test("inline fenced spans stay prose and following tables render without stray fences", () => {
  const messages = planDiscordReply("```npm test``` runs it.\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nDone.");
  assert.ok(messages.length <= 3);
  const output = messages.join("\n\n");
  const segments = extractMarkdownSegments(output);
  assert.deepEqual(segments.map((segment) => segment.type), ["text", "code", "text"]);
  assert.equal(segments[0].text, "```npm test``` runs it.");
  assert.equal(segments[1].closed, true);
  assert.equal(segments[1].content, "| A | B |\n| - | - |\n| 1 | 2 |");
  assert.equal(segments[2].text, "Done.");
  assert.ok(!output.endsWith("\n```"));
});

test("oversized fence openings fall back to text splitting without losing content", () => {
  for (const openingLength of [95, 100, 105]) {
    const source = `\`\`\`${"x".repeat(openingLength - 3)}\nbody\n\`\`\``;
    const messages = planDiscordReply(source, { limit: 100 });
    assert.ok(messages.every((message) => message.length <= 100));
    assert.equal(messages.join("").replace(/\n/g, ""), source.replace(/\n/g, ""));
  }
  assert.throws(() => planDiscordReply("body", { limit: 45 }), RangeError);
});
