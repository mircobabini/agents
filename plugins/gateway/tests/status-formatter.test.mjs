import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSlackBlocks, buildSlackFallbackText, planSlackReply } from "../src/platforms/slack/status-formatter.js";

function findTableBlock(blocks) {
  return (blocks || []).find((block) => block.type === "table");
}

function tableBlocks(blocks) {
  return (blocks || []).filter((block) => block.type === "table");
}

function cellChars(table) {
  return table.rows.flat().reduce((sum, cell) => sum + (cell.text?.length ?? cell.elements.flatMap((el) => el.elements).reduce((n, el) => n + (el.text || el.url || "").length, 0)), 0);
}

test("whitespace between tables creates no Slack prose section", () => {
  const table = "| A | B |\n|---|---|\n| 1 | 2 |";
  assert.deepEqual(buildSlackBlocks(`${table}\n \t \n${table}`).map((block) => block.type), ["table", "table"]);
  assert.deepEqual(buildSlackBlocks(`  intro  \n${table}\n  outro  `)
    .filter((block) => block.type === "section").map((block) => block.text.text), ["intro", "outro"]);
});

test("markdown table renders as a Slack table block", () => {
  const md = [
    "Traffic summary:",
    "",
    "| Day | Sessions |",
    "| --- | --- |",
    "| Mon | 100 |",
    "| Tue | 250 |",
  ].join("\n");
  const blocks = buildSlackBlocks(md);
  const table = findTableBlock(blocks);
  assert.ok(table, "expected a table block");
  assert.equal(table.rows.length, 3);
  assert.equal(table.rows[1][1].text, "100");
});

test("empty table cells never produce empty text (Slack invalid_blocks)", () => {
  // Empty corner header + a short row that gets padded — both produced
  // text:"" cells before 2026-06-09, which Slack rejects and the whole
  // reply died. Regression: every cell must be non-empty.
  const md = [
    "| | Sessions | Users |",
    "| --- | --- | --- |",
    "| Mon | 100 |",
    "| `` | 250 | 40 |",
  ].join("\n");
  const blocks = buildSlackBlocks(md);
  const table = findTableBlock(blocks);
  assert.ok(table, "expected a table block");
  for (const row of table.rows) {
    for (const cell of row) {
      assert.equal(typeof cell.text, "string");
      assert.ok(cell.text.length > 0, `cell text must be non-empty, got ${JSON.stringify(cell)}`);
    }
  }
});

test("a table followed by more prose still renders natively", () => {
  const md = [
    "| Model | Effort |",
    "| --- | --- |",
    "| GPT-5.6 | high |",
    "",
    "Use this for hard debugging.",
  ].join("\n");
  const blocks = buildSlackBlocks(md, "Model: test");

  assert.equal(blocks[0].type, "table");
  assert.equal(blocks[1].type, "section");
  assert.match(blocks[1].text.text, /hard debugging/);
});

test("two tables in one message both render natively", () => {
  // Slack accepts several table blocks per message (verified 2026-10-31).
  const md = [
    "| Model | Effort |",
    "| --- | --- |",
    "| GPT-5.6 | high |",
    "",
    "| Task | Pick |",
    "| --- | --- |",
    "| Review | GPT-5.6 |",
  ].join("\n");
  const blocks = buildSlackBlocks(md, "Model: test");

  assert.equal(tableBlocks(blocks).length, 2);
  assert.equal(blocks.filter((block) => /```/.test(block.text?.text || "")).length, 0);
});

test("tables past the message's 20k table budget fall back to code blocks", () => {
  const big = (tag) => {
    const lines = ["| Id | Notes |", "| --- | --- |"];
    for (let i = 1; i <= 30; i += 1) lines.push(`| ${tag}${i} | ${"x".repeat(250)} |`);
    return lines.join("\n");
  };
  const blocks = buildSlackBlocks([big("a"), big("b"), big("c")].join("\n\n"));
  const tables = tableBlocks(blocks);
  assert.equal(tables.length, 2);
  assert.ok(tables.reduce((sum, table) => sum + cellChars(table), 0) <= 20000);
  assert.ok(blocks.some((block) => /```[\s\S]*c1/.test(block.text?.text || "")), "third table kept as code");
});

test("a fenced table remains a code block", () => {
  const md = [
    "```",
    "| Model | Effort |",
    "| --- | --- |",
    "| GPT-5.6 | high |",
    "```",
  ].join("\n");
  const blocks = buildSlackBlocks(md, "Model: test");

  assert.equal(findTableBlock(blocks), undefined);
  assert.match(blocks[0].text.text, /^```/);
});

const TABLE = [
  "| Model | Effort |",
  "| --- | --- |",
  "| GPT-5.6 | high |",
].join("\n");

test("planSlackReply keeps a multi-table reply in one message", () => {
  const messages = planSlackReply(`Intro.\n\n${TABLE}\n\nMiddle prose.\n\n${TABLE}\n\nOutro.`);
  assert.equal(messages.length, 1);
  const blocks = buildSlackBlocks(messages[0]);
  assert.deepEqual(blocks.map((block) => block.type), ["section", "table", "section", "table", "section"]);
});

test("planSlackReply starts a new message when table text passes Slack's 20k per-message cap", () => {
  const big = (tag) => {
    const lines = ["| Id | Notes |", "| --- | --- |"];
    for (let i = 1; i <= 30; i += 1) lines.push(`| ${tag}${i} | ${"x".repeat(250)} |`);
    return lines.join("\n");
  };
  const messages = planSlackReply([big("a"), "Between.", big("b"), "Between.", big("c")].join("\n\n"));
  assert.equal(messages.length, 2);
  for (const message of messages) {
    const tables = tableBlocks(buildSlackBlocks(message));
    assert.ok(tables.length >= 1);
    assert.ok(tables.reduce((sum, table) => sum + cellChars(table), 0) <= 20000);
  }
});

test("planSlackReply keeps plain prose chunking unchanged", () => {
  assert.deepEqual(planSlackReply("No tables here."), ["No tables here."]);
  const long = "Filler paragraph about membership levels.\n\n".repeat(120);
  const messages = planSlackReply(long);
  assert.ok(messages.length > 1);
  for (const message of messages) assert.ok(message.length <= 3500);
});

test("allowNativeTable: false forces code blocks", () => {
  const blocks = buildSlackBlocks(`Filler.\n\n${TABLE}`, { allowNativeTable: false }, "Model: test");
  assert.equal(findTableBlock(blocks), undefined, "table must not render natively");
  assert.ok(blocks.some((block) => /```/.test(block.text?.text || "")), "table renders as code block");
});

test("Slack links inside cells do not shift columns and render as links", () => {
  // Regression: slackifyMarkdown turns [label](url) into <url|label>; the
  // pipe inside the link used to be read as a column separator, so every
  // row slid one column right and lost its last cell.
  const md = [
    "Reports in the group:",
    "",
    "| # | Report | Author | Created | Last editor |",
    "| --- | --- | --- | --- | --- |",
    "| 101 | <https://example.test/reports?id=101|Alpha - revenue by customer> | Test User A | 2026-01-10 | Test User B |",
    "| 102 | <https://example.test/reports?id=102|Beta - active customers> | Test User A | 2026-01-11 | |",
  ].join("\n");
  const table = findTableBlock(buildSlackBlocks(md, "Model: test"));
  assert.ok(table, "expected a native table");
  for (const row of table.rows) assert.equal(row.length, 5);
  const link = table.rows[1][1];
  assert.equal(link.type, "rich_text");
  assert.deepEqual(link.elements[0].elements, [
    { type: "link", url: "https://example.test/reports?id=101", text: "Alpha - revenue by customer" },
  ]);
  assert.equal(table.rows[1][4].text, "Test User B");
  assert.equal(table.rows[2][4].text, " ");
});

test("mentions, bold, escaped pipes and CommonMark links in cells", () => {
  const md = [
    "| Owner | Status | Link |",
    "| --- | --- | --- |",
    "| <@U_TEST_001> | *done* \\| shipped | [ticket](https://example.test/t/1) |",
  ].join("\n");
  const table = findTableBlock(buildSlackBlocks(md));
  assert.ok(table);
  const [owner, status, link] = table.rows[1];
  assert.deepEqual(owner.elements[0].elements, [{ type: "user", user_id: "U_TEST_001" }]);
  assert.deepEqual(status.elements[0].elements, [
    { type: "text", text: "done", style: { bold: true } },
    { type: "text", text: " | shipped" },
  ]);
  assert.deepEqual(link.elements[0].elements, [{ type: "link", url: "https://example.test/t/1", text: "ticket" }]);
});

test("code-block fallback aligns on link labels, never on link markup", () => {
  const md = [
    "| Report | Author |",
    "| --- | --- |",
    "| <https://example.test/r/1|Alpha> | Test User A |",
  ].join("\n");
  const blocks = buildSlackBlocks(md, { allowNativeTable: false });
  const code = blocks[0].text.text;
  assert.doesNotMatch(code, /https:/);
  assert.match(code, /Alpha\s+\| Test User A/);
});

test("chunk text over the section cap splits into sections instead of truncating", () => {
  // Chunks run up to 3500/3800 chars but Slack sections cap at ~3000. When a
  // chunk contains a table, blocks are force-built — the prose around the
  // table must split across sections, not silently truncate at 2900.
  const prose = `${"Sentence about membership pricing tiers. ".repeat(75).trim()} END-OF-PROSE-SENTINEL`;
  assert.ok(prose.length > 2900, "prose must exceed the section cap");
  const chunk = `${prose}\n\n${TABLE}`;
  const blocks = buildSlackBlocks(chunk, { allowNativeTable: false });

  assert.equal(findTableBlock(blocks), undefined);
  const sections = blocks.filter((block) => block.type === "section");
  assert.ok(sections.length >= 3, "long prose splits into multiple sections plus the table code block");
  for (const section of sections) {
    assert.ok(section.text.text.length <= 2900, "every section stays under the cap");
  }
  const joined = sections.map((section) => section.text.text).join("\n");
  assert.ok(joined.includes("END-OF-PROSE-SENTINEL"), "tail of the prose must survive");
  assert.ok(/```/.test(joined), "table renders as a code block");
});

test("options object is not swallowed as a footer and default keeps native rendering", () => {
  const md = `Summary first.\n\n${TABLE}`;
  const withOptions = buildSlackBlocks(md, { allowNativeTable: true }, "Model: test");
  assert.ok(findTableBlock(withOptions), "eligible reply still renders natively");
  const context = withOptions.find((block) => block.type === "context");
  assert.ok(context, "footer context block survives the options arg");

  const withoutOptions = buildSlackBlocks(md, "Model: test");
  assert.ok(findTableBlock(withoutOptions), "no-options call keeps prior behavior");
});

function markdownTable(rowCount, { intro = "Items:", outro = "" } = {}) {
  const lines = [intro, "", "| Item | Count |", "| --- | --- |"];
  for (let i = 1; i <= rowCount; i += 1) lines.push(`| item-${String(i).padStart(3, "0")} | ${i} |`);
  if (outro) lines.push("", outro);
  return lines.join("\n");
}

function codeRows(blocks) {
  return (blocks || [])
    .filter((block) => block.type === "section")
    .flatMap((block) => block.text.text.split("\n"))
    .filter((line) => /^item-\d{3}/.test(line));
}

test("a trailing table at Slack's row limit still renders natively", () => {
  const table = findTableBlock(buildSlackBlocks(markdownTable(99)));
  assert.ok(table, "expected a table block");
  assert.equal(table.rows.length, 100);
  assert.equal(table.rows.at(-1)[0].text, "item-099");
});

test("a trailing table over Slack's row limit keeps every row as code blocks", () => {
  const blocks = buildSlackBlocks(markdownTable(150));
  assert.equal(findTableBlock(blocks), undefined, "no native table that would drop rows");
  const rows = codeRows(blocks);
  assert.equal(rows.length, 150);
  assert.match(rows.at(-1), /^item-150/);
  for (const block of blocks.filter((b) => b.type === "section")) {
    assert.ok(block.text.text.length <= 2900, "each section fits Slack's text limit");
  }
});

test("a long code-rendered table splits into fenced chunks that each repeat the header", () => {
  const blocks = buildSlackBlocks(markdownTable(300, { outro: "Done." }));
  const tableSections = blocks.filter((b) => b.type === "section" && b.text.text.startsWith("```"));
  assert.ok(tableSections.length > 1, "expected more than one chunk");
  for (const section of tableSections) {
    const text = section.text.text;
    assert.ok(text.endsWith("```"), "each chunk closes its own fence");
    assert.match(text.split("\n")[1], /^Item\s+\| Count/, "each chunk repeats the header");
    assert.ok(text.length <= 2900);
  }
  assert.equal(codeRows(blocks).length, 300);
});

function wideTable(columnCount, rowCount, { cellLength = 45, outro = "" } = {}) {
  const cell = (row, col) => `r${row}c${col}-`.padEnd(cellLength, "x");
  const header = Array.from({ length: columnCount }, (_, c) => `col${c + 1}`);
  const lines = ["Diagnostics:", "", `| ${header.join(" | ")} |`, `|${" --- |".repeat(columnCount)}`];
  for (let r = 1; r <= rowCount; r += 1) {
    lines.push(`| ${Array.from({ length: columnCount }, (_, c) => cell(r, c + 1)).join(" | ")} |`);
  }
  if (outro) lines.push("", outro);
  return lines.join("\n");
}

function fencedSections(blocks) {
  return (blocks || []).filter((b) => b.type === "section" && b.text.text.startsWith("```"));
}

test("a wide code-rendered table keeps the last column of every row and closes every fence", () => {
  // 30 columns x 45-char cells: one formatted row alone used to exceed the
  // section limit and got sliced, losing the row tail and the closing fence.
  const blocks = buildSlackBlocks(wideTable(30, 20, { outro: "Done." }));
  const sections = fencedSections(blocks);
  assert.ok(sections.length > 0, "expected code-rendered table sections");
  for (const section of sections) {
    const text = section.text.text;
    assert.ok(text.length <= 2900, "each section fits Slack's text limit");
    assert.ok(text.endsWith("```"), "each section closes its own fence");
  }
  const lines = sections.flatMap((s) => s.text.text.split("\n"));
  for (let r = 1; r <= 20; r += 1) {
    const row = lines.find((line) => line.startsWith(`r${r}c1-`));
    assert.ok(row, `row ${r} present`);
    assert.match(row, new RegExp(`\\| r${r}c30-x*\\s*$`), `row ${r} keeps its last column`);
  }
});

test("a table with more columns than fit on one line renders as fenced column groups", () => {
  const blocks = buildSlackBlocks(wideTable(200, 3, { cellLength: 8, outro: "Done." }));
  const sections = fencedSections(blocks);
  assert.ok(sections.length >= 2, "expected at least two column groups");
  for (const section of sections) {
    assert.ok(section.text.text.length <= 2900);
    assert.ok(section.text.text.endsWith("```"));
  }
  const text = sections.map((s) => s.text.text).join("\n");
  assert.match(text, /r3c200-/, "last cell of the last column survives");
  assert.match(text, /col200/, "last header survives");
});

test("a reply never exceeds Slack's 50-block limit and says when it was truncated", () => {
  // Unchunked callers pass the whole reply: 101 wide rows at one row per
  // section would be 101 blocks and Slack would reject the whole post.
  const blocks = buildSlackBlocks(wideTable(30, 101), "Tools: search");
  assert.ok(blocks.length <= 50, `got ${blocks.length} blocks`);
  const footer = blocks.at(-1);
  assert.equal(footer.type, "context");
  assert.equal(footer.elements[0].text, "Tools: search", "footer is kept last");
  const marker = blocks.at(-2);
  assert.equal(marker.type, "context");
  assert.match(marker.elements[0].text, /truncated: \d+ more blocks? not shown/);
  for (const section of fencedSections(blocks)) assert.ok(section.text.text.endsWith("```"));
});

test("a reply within the block limit gets no truncation marker", () => {
  const blocks = buildSlackBlocks(markdownTable(300, { outro: "Done." }), "Tools: search");
  assert.ok(blocks.length <= 50);
  assert.ok(!JSON.stringify(blocks).includes("Reply truncated"));
});

test("planSlackReply splits a long table into native tables that repeat the header", () => {
  const messages = planSlackReply(markdownTable(150, { outro: "Done." }));
  assert.equal(messages.length, 1);
  const tables = tableBlocks(buildSlackBlocks(messages[0]));
  assert.equal(tables.length, 2, "both parts render natively");
  for (const table of tables) {
    assert.equal(table.rows[0][0].text, "Item");
    assert.ok(table.rows.length <= 100);
  }
  assert.equal(tables.reduce((sum, table) => sum + table.rows.length - 1, 0), 150);
  assert.match(messages.at(-1), /Done\.$/);
});

test("planSlackReply splits a table over Slack's 10k character budget", () => {
  const lines = ["| Id | Notes |", "| --- | --- |"];
  for (let i = 1; i <= 60; i += 1) lines.push(`| ${i} | ${"lorem ipsum ".repeat(25).trim()} |`);
  const messages = planSlackReply(lines.join("\n"));
  let total = 0;
  let parts = 0;
  for (const message of messages) {
    const tables = tableBlocks(buildSlackBlocks(message));
    assert.ok(tables.length, "every part renders natively");
    let messageChars = 0;
    for (const table of tables) {
      const chars = cellChars(table);
      assert.ok(chars <= 10000, `table cell text ${chars} must stay under 10k`);
      messageChars += chars;
      total += table.rows.length - 1;
      parts += 1;
    }
    assert.ok(messageChars <= 20000, `message cell text ${messageChars} must stay under 20k`);
  }
  assert.ok(parts >= 2);
  assert.equal(total, 60);
});

test("comparison signs in cells do not merge columns", () => {
  const md = ["| A | B | C |", "| --- | --- | --- |", "| x<y | y>z | end |"].join("\n");
  const table = findTableBlock(buildSlackBlocks(md));
  assert.ok(table);
  assert.deepEqual(table.rows[1].map((cell) => cell.text), ["x<y", "y>z", "end"]);
});

test("stray backticks do not merge columns", () => {
  const md = ["| A | B | C |", "| --- | --- | --- |", "| it`s | b | c`d |"].join("\n");
  const table = findTableBlock(buildSlackBlocks(md));
  assert.ok(table);
  assert.equal(table.rows[1].length, 3);
  assert.equal(table.rows[1][2].text, "cd");
});

test("a code span that closes inside its cell keeps a < from opening a token", () => {
  const md = ["| A | B |", "| --- | --- |", "| `<https://x` | b |"].join("\n");
  const table = findTableBlock(buildSlackBlocks(md));
  assert.ok(table);
  assert.deepEqual(table.rows[1].map((cell) => cell.text), ["<https://x", "b"]);
});

test("arithmetic asterisks in cells are not bold", () => {
  const md = ["| Expr | Value |", "| --- | --- |", "| 2*3*4 | *24* |"].join("\n");
  const table = findTableBlock(buildSlackBlocks(md));
  assert.ok(table);
  assert.deepEqual(table.rows[1][0], { type: "raw_text", text: "2*3*4" });
  assert.deepEqual(table.rows[1][1].elements[0].elements, [{ type: "text", text: "24", style: { bold: true } }]);
});

test("a table wider than 20 columns keeps every cell as code blocks", () => {
  const header = Array.from({ length: 21 }, (_, i) => `h${i}`);
  const lines = [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`];
  for (let r = 1; r <= 10; r += 1) lines.push(`| ${header.map((_, c) => `r${r}c${c}-`.padEnd(40, "x")).join(" | ")} |`);
  const messages = planSlackReply(`Intro.\n\n${lines.join("\n")}\n\nOutro.`);
  const blocks = messages.flatMap((message) => buildSlackBlocks(message) || []);
  assert.equal(findTableBlock(blocks), undefined);
  const text = blocks.filter((b) => b.type === "section").map((b) => b.text.text).join("\n");
  for (let r = 1; r <= 10; r += 1) assert.match(text, new RegExp(`r${r}c20-`), `row ${r} keeps its last cell`);
  for (const block of blocks.filter((b) => b.type === "section" && b.text.text.startsWith("```"))) {
    assert.ok(block.text.text.endsWith("```"));
  }
});

test("planSlackReply keeps every message of a many-table reply within 50 blocks", () => {
  const small = ["| K | V |", "| --- | --- |", "| a | 1 |"].join("\n");
  const reply = Array.from({ length: 60 }, (_, i) => `Table ${i + 1}:\n\n${small}`).join("\n\n");
  const messages = planSlackReply(reply);
  assert.ok(messages.length > 1 && messages.length < 60);
  let tables = 0;
  for (const message of messages) {
    const blocks = buildSlackBlocks(message, "Model: test");
    assert.ok(blocks.length <= 50);
    assert.ok(!JSON.stringify(blocks).includes("Reply truncated"));
    tables += tableBlocks(blocks).length;
  }
  assert.equal(tables, 60);
});

test("buildSlackFallbackText keeps a table message's text under Slack's limit", () => {
  // 2026-09-30: a reply with a large table planned fine, but the message's
  // `text` was the serialized table (up to 9k chars) and Slack rejected the
  // post with msg_too_long, so the whole reply was lost.
  const wideRows = Array.from({ length: 40 }, (_, i) => `| project-${i} | ${"f".repeat(70)} | ${"n".repeat(70)} |`);
  const wideTable = ["| Project | Finding | Notes |", "| --- | --- | --- |", ...wideRows].join("\n");
  const [message] = planSlackReply(`Intro paragraph.\n\n${wideTable}\n\nOutro.`);
  const footer = "Model: x-ai/grok-4.5  •  Tier: mid";
  const text = buildSlackFallbackText(message, footer);
  assert.ok(message.length > 4000, "fixture table message should exceed Slack's limit");
  assert.ok(text.length < 4000, `fallback text is ${text.length} chars`);
  assert.ok(text.includes("Intro paragraph."));
  assert.ok(text.includes("(table attached)"));
  assert.ok(text.endsWith(footer));
  assert.ok(!text.includes("| ---"));
});

test("buildSlackFallbackText leaves prose messages unchanged", () => {
  assert.equal(buildSlackFallbackText("Just prose.", "Footer"), "Just prose.\n\nFooter");
  assert.equal(buildSlackFallbackText("No footer."), "No footer.");
});

test("buildSlackFallbackText truncates prose that would still exceed the limit", () => {
  const long = "word ".repeat(1200).trim();
  const text = buildSlackFallbackText(long, "Footer");
  assert.ok(text.length <= 3800, `got ${text.length}`);
  assert.ok(text.includes("…"));
  assert.ok(text.endsWith("Footer"));
});

test("native table cells decode the mrkdwn entities slackifyMarkdown adds to code spans", () => {
  const blocks = buildSlackBlocks("| Hook | Code |\n|---|---|\n| x | `$a-&gt;b &amp;&amp; &lt;br&gt;` |");
  const table = findTableBlock(blocks);
  assert.deepEqual(table.rows[1][1], { type: "raw_text", text: "$a->b && <br>" });
});
