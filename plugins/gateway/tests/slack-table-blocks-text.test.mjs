import { test } from "node:test";
import assert from "node:assert/strict";
import { flattenMessageText, slackTableBlocksText } from "../src/platforms/slack/helpers.js";

const raw = (text) => ({ type: "raw_text", text });
const rich = (...elements) => ({
  type: "rich_text",
  elements: [{ type: "rich_text_section", elements }],
});

// Shape of a real table-only message: text is Slack's generic fallback.
const tableMessage = {
  text: "This message contains interactive elements.",
  blocks: [{
    type: "table",
    rows: [
      [raw("Site"), raw("Version"), raw("Customer")],
      [raw("example.com"), raw("7.4"), rich({ type: "link", url: "https://crm.example.com/customers?id=1", text: "Acme Ltd" })],
      [raw("example.org"), raw("8.0"), rich({ type: "text", text: "Yes", style: { bold: true } }, { type: "text", text: " (" }, { type: "user", user_id: "U_TEST_001" }, { type: "text", text: ")" })],
    ],
  }],
};

test("flattenMessageText renders a table block as pipe rows", () => {
  const text = flattenMessageText(tableMessage);
  assert.equal(text, [
    "This message contains interactive elements.",
    "| Site | Version | Customer |",
    "| --- | --- | --- |",
    "| example.com | 7.4 | <https://crm.example.com/customers?id=1|Acme Ltd> |",
    "| example.org | 8.0 | Yes (<@U_TEST_001>) |",
  ].join("\n"));
});

test("table cells keep one row per line and escape bare pipes, not link labels", () => {
  const text = slackTableBlocksText([{
    type: "table",
    rows: [[raw("a|b"), raw("line one\nline two")], [rich({ type: "link", url: "https://example.com" }), raw("")]],
  }]);
  assert.equal(text, "| a\\|b | line one line two |\n| --- | --- |\n| <https://example.com> |  |");
});

test("messages without table blocks are unchanged", () => {
  assert.equal(slackTableBlocksText(undefined), "");
  assert.equal(slackTableBlocksText([{ type: "section", text: { text: "hi" } }]), "");
  assert.equal(flattenMessageText({ text: "plain", blocks: [{ type: "rich_text", elements: [] }] }), "plain");
});

test("several tables in one message are separated", () => {
  const block = { type: "table", rows: [[raw("x")]] };
  assert.equal(slackTableBlocksText([block, block]), "| x |\n| --- |\n\n| x |\n| --- |");
});

test("pipes in plain text and in link labels are escaped, the link delimiter is not", () => {
  const text = slackTableBlocksText([{
    type: "table",
    rows: [
      [raw("Requirement"), raw("Link")],
      [raw("a | b > c"), rich({ type: "link", url: "https://example.com/x", text: "A | B" })],
    ],
  }]);
  assert.equal(text, "| Requirement | Link |\n| --- | --- |\n| a \\| b > c | <https://example.com/x|A \\| B> |");
});

test("short rows are padded to the table width", () => {
  const text = slackTableBlocksText([{ type: "table", rows: [[raw("a")], [raw("x"), raw("y")]] }]);
  assert.equal(text, "| a |  |\n| --- | --- |\n| x | y |");
});

test("a table stays in its position between section blocks", () => {
  const text = flattenMessageText({
    text: "(table attached)",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: "Before the table." } },
      { type: "table", rows: [[raw("k")], [raw("v")]] },
      { type: "section", text: { type: "mrkdwn", text: "After the table." } },
    ],
  });
  assert.equal(text, "(table attached)\nBefore the table.\n| k |\n| --- |\n| v |\nAfter the table.");
});
