import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFooters, prettifyToolName } from "../src/platforms/tool-status.js";
import * as slack from "../src/platforms/slack/status-formatter.js";
import * as discord from "../src/platforms/discord/status-formatter.js";

test("prettifyToolName title-cases words and dots MCP segments", () => {
  assert.equal(prettifyToolName("read_file"), "Read File");
  assert.equal(prettifyToolName("mcp__srv__do_x"), "Srv.Do X");
  assert.equal(prettifyToolName("  "), "");
  assert.equal(prettifyToolName(null), "");
});

test("appendFooters trims the body and skips empty footers", () => {
  assert.equal(appendFooters(" body ", "", "f1", "f2"), "body\n\nf1\nf2");
  assert.equal(appendFooters(null), "");
  assert.equal(slack.appendSlackFooters, appendFooters);
  assert.equal(discord.appendFooters, appendFooters);
});

test("tools footer dedupes, caps at 8, and uses each platform's emoji and prefix", () => {
  const many = Array.from({ length: 10 }, (_, i) => `t_${i}`);
  assert.equal(slack.buildToolsFooter(["read_file", "read_file", "", "x"]), "Tools: :page_facing_up: Read File  •  :wrench: X");
  assert.equal(discord.buildToolsFooter(["read_file", "x"]), "-# Tools: 📄 Read File  •  🔧 X");
  assert.match(slack.buildToolsFooter(many), /  •  \+2 more$/);
  assert.equal(slack.buildToolsFooter(null), "");
});

test("model footer carries the platform prefix and optional tier", () => {
  assert.equal(slack.buildModelFooter({ model: "m", tier: "hi" }), "Model: m  •  Tier: hi");
  assert.equal(discord.buildModelFooter({ model: "m" }), "-# Model: m");
  assert.equal(discord.buildModelFooter({}), "");
});

test("progress line keeps the latest event per tool, last five, with status marks", () => {
  assert.equal(slack.buildProgressLine([]), ":thought_balloon: Thinking...");
  assert.equal(discord.buildProgressLine(), "💭 Thinking…");
  const events = [{ name: "read_url", status: "done" }, { name: "x", status: "error" }, { name: "read_url" }];
  assert.equal(slack.buildProgressLine(events), ":thought_balloon: :open_book: Read Url ...  •  :wrench: X ✗");
  assert.equal(discord.buildProgressLine(events), "💭 📖 Read Url …  •  🔧 X ✗");
  const eight = Array.from({ length: 8 }, (_, i) => ({ name: `t_${i}`, status: "done" }));
  assert.equal(discord.buildProgressLine(eight).split("  •  ").length, 5);
});
