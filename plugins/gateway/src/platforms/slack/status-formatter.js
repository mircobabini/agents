import { extractMarkdownSegments } from "../../runtime/markdown-tables.js";
import { chunkSlackMessage } from "./helpers.js";
import { appendFooters, createToolStatusFormatter } from "../tool-status.js";

const TOOL_EMOJI_MAP = {
  recall_memory: ":brain:",
  store_memory: ":brain:",
  browse_code: ":mag:",
  list_code: ":open_file_folder:",
  search_code: ":mag:",
  read_file: ":page_facing_up:",
  write_file: ":memo:",
  list_directory: ":open_file_folder:",
  run_command: ":zap:",
  // read_url is the curated read skill (cached, YouTube transcripts,
  // Firecrawl fallback). web_fetch is the raw HTTP fallback for API endpoints
  // / page-source inspection. They get distinct emoji so the Slack tools
  // footer signals which path was taken at a glance.
  read_url: ":open_book:",
  web_fetch: ":globe_with_meridians:",
  search_messages: ":speech_balloon:",
  get_thread_messages: ":speech_balloon:",
  get_recent_messages: ":speech_balloon:",
  summarize_chat: ":spiral_note_pad:",
  export_content: ":paperclip:",
  add_idea: ":bulb:",
  // Pseudo-tool emitted by the turn handler's claims verification pass.
  verify_claims: ":white_check_mark:",
  // Pseudo-tool emitted by the relevance gate when new messages land mid-draft.
  double_take: ":eyes:",
};

const MAX_BLOCK_TEXT_LENGTH = 2900;
// Slack's table block accepts at most 100 rows, header included.
const SLACK_TABLE_MAX_ROWS = 100;
// Slack rejects a message with more than 50 blocks (invalid_blocks).
const SLACK_MAX_BLOCKS = 50;
// Code-rendered tables: widest a column may be, and the narrowest a column is
// allowed to shrink to when the table has many columns.
const CODE_TABLE_MAX_COLUMN_WIDTH = 40;
const CODE_TABLE_MIN_COLUMN_WIDTH = 3;
const CODE_TABLE_COLUMN_SEPARATOR = " | ";
// A fenced chunk with one data row is "```", header, separator, row, "```"
// joined by newlines: 3 lines of equal length L plus 10 chars. The longest row
// that still fits one section with its header is therefore:
const CODE_TABLE_MAX_LINE_LENGTH = Math.floor((MAX_BLOCK_TEXT_LENGTH - 10) / 3);
// Most columns that fit on one line at the minimum width. Wider tables are
// rendered as several column groups.
const CODE_TABLE_MAX_COLUMNS = Math.floor(
  (CODE_TABLE_MAX_LINE_LENGTH + CODE_TABLE_COLUMN_SEPARATOR.length)
    / (CODE_TABLE_MIN_COLUMN_WIDTH + CODE_TABLE_COLUMN_SEPARATOR.length),
);

export { appendFooters as appendSlackFooters };

export const { buildToolsFooter, buildModelFooter, buildProgressLine } = createToolStatusFormatter({
  emojiMap: TOOL_EMOJI_MAP,
  fallbackEmoji: ":wrench:",
  thinkingEmoji: ":thought_balloon:",
  ellipsis: "...",
});

// Opening of a Slack `<...>` token: link, mailto, user/channel mention, or special mention.
const SLACK_TOKEN_OPEN = /^<(?:[@#!]|https?:\/\/|mailto:)/i;

function extractSlackSegments(markdown) {
  return extractMarkdownSegments(markdown, {
    tokenOpen: SLACK_TOKEN_OPEN,
    protectCodePipes: false,
    fencedCode: false,
    trimText: true,
  });
}

function buildSectionBlock(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  return {
    type: "section",
    text: {
      type: "mrkdwn",
      text: trimmed.slice(0, MAX_BLOCK_TEXT_LENGTH),
    },
  };
}

// Long text becomes multiple section blocks instead of a single truncated
// one — chunk sizes (3500/3800) exceed Slack's ~3000-char section cap, so
// slicing would silently drop content.
function buildSectionBlocks(text) {
  const trimmed = String(text || "").trim();
  const blocks = [];
  let remaining = trimmed;
  while (remaining.length > MAX_BLOCK_TEXT_LENGTH) {
    let splitAt = remaining.lastIndexOf("\n\n", MAX_BLOCK_TEXT_LENGTH);
    if (splitAt < MAX_BLOCK_TEXT_LENGTH * 0.5) splitAt = remaining.lastIndexOf("\n", MAX_BLOCK_TEXT_LENGTH);
    if (splitAt < MAX_BLOCK_TEXT_LENGTH * 0.5) splitAt = remaining.lastIndexOf(" ", MAX_BLOCK_TEXT_LENGTH);
    if (splitAt < MAX_BLOCK_TEXT_LENGTH * 0.5) splitAt = MAX_BLOCK_TEXT_LENGTH;
    const block = buildSectionBlock(remaining.slice(0, splitAt));
    if (block) blocks.push(block);
    remaining = remaining.slice(splitAt).trim();
  }
  const block = buildSectionBlock(remaining);
  if (block) blocks.push(block);
  return blocks;
}

// Slack's table block limits: 100 rows (header included), 20 columns, and
// 10,000 characters across one table's cells. A message may carry several
// table blocks, up to 20,000 cell characters across all of them.
const SLACK_TABLE_MAX_COLUMNS = 20;
const SLACK_TABLE_MAX_CHARS = 10000;
// Headroom under the per-table and per-message caps: link URLs may count toward them.
const TABLE_CHAR_BUDGET = 9000;
const MESSAGE_TABLE_CHAR_BUDGET = 18000;
// Blocks a planned message may use, leaving room for a footer and a truncation note.
const MESSAGE_BLOCK_BUDGET = SLACK_MAX_BLOCKS - 2;
const TABLE_CELL_MAX_CHARS = 300;

// Inline markup a table cell can carry. Slack mrkdwn forms come from the
// model or from slackifyMarkdown; CommonMark forms survive inside fences,
// which slackifyMarkdown leaves untouched.
const CELL_TOKEN = new RegExp([
  "<(https?:\\/\\/[^|>\\s]+)(?:\\|([^>]*))?>", // 1,2 Slack link
  "\\[([^\\]\\n]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)", // 3,4 CommonMark link
  "<@([UW][A-Z0-9_]+)(?:\\|[^>]*)?>", // 5 user mention
  "<#(C[A-Z0-9_]+)(?:\\|[^>]*)?>", // 6 channel mention
  "`([^`]+)`", // 7 inline code
  "\\*\\*(?=\\S)([^*\\n]+?)(?<=\\S)\\*\\*", // 8 CommonMark bold
  "(?<![\\p{L}\\p{N}])\\*(?=\\S)([^*\\n]+?)(?<=\\S)\\*(?![\\p{L}\\p{N}])", // 9 Slack bold
].join("|"), "gu");

// Native table cells are raw_text / rich_text, not mrkdwn: Slack shows the
// mrkdwn entities slackifyMarkdown put in code spans literally, so decode them.
function unescapeCellText(text) {
  return String(text || "")
    .replace(/\\\|/g, "|")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseCellElements(cell) {
  const source = unescapeCellText(cell);
  const elements = [];
  let rich = false;
  let lastIndex = 0;
  const pushText = (text, style) => {
    if (!text) return;
    elements.push(style ? { type: "text", text, style } : { type: "text", text });
  };
  for (const match of source.matchAll(CELL_TOKEN)) {
    pushText(source.slice(lastIndex, match.index));
    lastIndex = match.index + match[0].length;
    const [, slackUrl, slackLabel, mdLabel, mdUrl, userId, channelId, code, mdBold, slackBold] = match;
    if (slackUrl || mdUrl) {
      rich = true;
      const url = slackUrl || mdUrl;
      const label = (slackUrl ? slackLabel : mdLabel) || "";
      elements.push(label.trim() ? { type: "link", url, text: label.trim() } : { type: "link", url });
    } else if (userId) {
      rich = true;
      elements.push({ type: "user", user_id: userId });
    } else if (channelId) {
      rich = true;
      elements.push({ type: "channel", channel_id: channelId });
    } else if (code) {
      pushText(code, { code: true });
    } else {
      rich = true;
      pushText(mdBold || slackBold, { bold: true });
    }
  }
  pushText(source.slice(lastIndex));
  return { rich, elements };
}

// What a reader sees in the cell: link labels, not the markup around them.
function cellDisplayText(cell) {
  return parseCellElements(cell).elements
    .map((el) => el.text || (el.type === "user" ? `@${el.user_id}` : el.type === "channel" ? `#${el.channel_id}` : el.url || ""))
    .join("");
}

function cellCharCount(cell) {
  return parseCellElements(cell).elements
    .reduce((sum, el) => sum + (el.text || "").length + (el.url || "").length, 0) || 1;
}

function buildTableCell(cell) {
  const { rich, elements } = parseCellElements(cell);
  if (!rich) {
    // Slack rejects table cells with empty text ("must be more than 0
    // characters" → invalid_blocks, which kills the whole reply), and
    // markdown tables legitimately have empty cells (corner headers,
    // sparse rows). Send a single space instead.
    const text = elements.map((el) => el.text).join("").replace(/`/g, "").slice(0, TABLE_CELL_MAX_CHARS);
    return { type: "raw_text", text: text || " " };
  }
  let budget = TABLE_CELL_MAX_CHARS;
  const bounded = [];
  for (const el of elements) {
    if (budget <= 0) break;
    if (el.text) {
      const text = el.text.slice(0, budget);
      budget -= text.length;
      bounded.push({ ...el, text });
    } else {
      bounded.push(el);
    }
  }
  return {
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements: bounded }],
  };
}

function tableCharCount(rows) {
  return rows.reduce((sum, row) => sum + row.reduce((acc, cell) => acc + cellCharCount(cell), 0), 0);
}

function fitsNativeTable(table) {
  return table.header.length <= SLACK_TABLE_MAX_COLUMNS
    && table.rows.length + 1 <= SLACK_TABLE_MAX_ROWS
    && tableCharCount([table.header, ...table.rows]) <= SLACK_TABLE_MAX_CHARS;
}

// A table over the row or character limit is cut into consecutive parts that
// each fit a native table block and repeat the header, so a long list still
// renders natively instead of as a code block. Tables
// wider than Slack's column limit cannot be split this way.
function splitTableForSlack(table) {
  if (table.header.length > SLACK_TABLE_MAX_COLUMNS) return [table];
  const headerChars = tableCharCount([table.header]);
  const parts = [];
  let rows = [];
  let chars = headerChars;
  for (const row of table.rows) {
    const rowChars = tableCharCount([row]);
    if (rows.length && (rows.length + 2 > SLACK_TABLE_MAX_ROWS || chars + rowChars > TABLE_CHAR_BUDGET)) {
      parts.push({ ...table, rows });
      rows = [];
      chars = headerChars;
    }
    rows.push(row);
    chars += rowChars;
  }
  parts.push({ ...table, rows });
  return parts;
}

function buildTableAttachment(table) {
  const rows = [table.header, ...table.rows];
  return {
    type: "table",
    column_settings: table.header.map((_, index) => ({
      align: table.alignments[index] || "left",
      is_wrapped: true,
    })),
    rows: rows.map((row) => row.map(buildTableCell)),
  };
}

// Per-column width cap for a code-rendered table with `columnCount` columns,
// chosen so that the header, the separator and any single row provably fit
// one section block together: columnCount * cap + separators <= max line.
function codeTableColumnCap(columnCount) {
  const separators = CODE_TABLE_COLUMN_SEPARATOR.length * (columnCount - 1);
  return Math.max(
    CODE_TABLE_MIN_COLUMN_WIDTH,
    Math.min(
      CODE_TABLE_MAX_COLUMN_WIDTH,
      Math.floor((CODE_TABLE_MAX_LINE_LENGTH - separators) / Math.max(columnCount, 1)),
    ),
  );
}

// Aligned code-block rendering, split into as many section blocks as needed:
// a single section holds ~3000 chars, and slicing one long fence would drop
// rows (or the tail of a wide row) silently. Each chunk repeats the header and
// closes its own fence. Tables with more columns than fit on one line at the
// minimum width are rendered as consecutive column groups. Cells render as
// their displayed text (link labels, not link markup).
function buildTableCodeBlocks(table) {
  if (!table.displayText) {
    const display = (row) => row.map(cellDisplayText);
    return buildTableCodeBlocks({ ...table, header: display(table.header), rows: table.rows.map(display), displayText: true });
  }
  const columnCount = table.header.length;
  if (columnCount > CODE_TABLE_MAX_COLUMNS) {
    const blocks = [];
    for (let start = 0; start < columnCount; start += CODE_TABLE_MAX_COLUMNS) {
      const pick = (row) => row.slice(start, start + CODE_TABLE_MAX_COLUMNS);
      blocks.push(...buildTableCodeBlocks({
        ...table,
        header: pick(table.header),
        alignments: pick(table.alignments || []),
        rows: table.rows.map(pick),
      }));
    }
    return blocks;
  }

  const rows = [table.header, ...table.rows];
  const cap = codeTableColumnCap(columnCount);
  const widths = table.header.map((_, index) => Math.min(
    cap,
    Math.max(...rows.map((row) => String(row[index] || "").length), CODE_TABLE_MIN_COLUMN_WIDTH),
  ));
  const formatRow = (row) => widths
    .map((width, index) => String(row[index] || "").slice(0, width).padEnd(width, " "))
    .join(CODE_TABLE_COLUMN_SEPARATOR);
  const head = [formatRow(table.header), widths.map((width) => "-".repeat(width)).join("-|-")];
  const fence = (lines) => ["```", ...head, ...lines, "```"].join("\n");
  const emptyLength = fence([]).length;
  const blocks = [];
  let chunk = [];
  let chunkLength = emptyLength;
  for (const line of table.rows.map(formatRow)) {
    // Each added row costs its length plus one newline.
    if (chunk.length && chunkLength + line.length + 1 > MAX_BLOCK_TEXT_LENGTH) {
      blocks.push(buildSectionBlock(fence(chunk)));
      chunk = [];
      chunkLength = emptyLength;
    }
    chunk.push(line);
    chunkLength += line.length + 1;
  }
  if (chunk.length || !blocks.length) blocks.push(buildSectionBlock(fence(chunk)));
  return blocks.filter(Boolean);
}

// Slack rejects a message over SLACK_MAX_BLOCKS blocks, and not every caller
// chunks a reply before building blocks. Keep the footer, drop the overflow and
// say so, instead of letting the whole post fail with invalid_blocks.
function capBlockCount(blocks, footerBlock) {
  const room = SLACK_MAX_BLOCKS - (footerBlock ? 1 : 0);
  if (blocks.length <= room) return footerBlock ? [...blocks, footerBlock] : blocks;
  const kept = blocks.slice(0, room - 1);
  const omitted = blocks.length - kept.length;
  kept.push({
    type: "context",
    elements: [{
      type: "mrkdwn",
      text: `_Reply truncated: ${omitted} more block${omitted === 1 ? "" : "s"} not shown (Slack allows ${SLACK_MAX_BLOCKS} blocks per message)._`,
    }],
  });
  return footerBlock ? [...kept, footerBlock] : kept;
}

function serializeTable(table) {
  const row = (cells) => `| ${cells.join(" | ")} |`;
  const separator = table.header.map((_, index) => {
    const align = table.alignments[index];
    if (align === "center") return ":---:";
    if (align === "right") return "---:";
    return "---";
  });
  return [row(table.header), row(separator), ...table.rows.map(row)].join("\n");
}


/**
 * Split a Slack reply into the messages it should be posted as. A message
 * holds as many tables as Slack allows (20,000 table characters, 50 blocks)
 * plus at most `limit` characters of prose, so a reply with a few tables
 * stays one message. Tables are never cut mid-row: a table over Slack's row
 * or character limit becomes several tables, each repeating the header.
 */
export function planSlackReply(text, limit = 3500) {
  const body = String(text || "").trim();
  const segments = extractSlackSegments(body);
  if (!segments.some((segment) => segment.type === "table")) {
    return chunkSlackMessage(body, limit);
  }

  const messages = [];
  let parts = [];
  let proseLength = 0;
  let tableChars = 0;
  let blockCount = 0;
  const flush = () => {
    if (parts.length) messages.push(parts.join("\n\n"));
    parts = [];
    proseLength = 0;
    tableChars = 0;
    blockCount = 0;
  };

  for (const segment of segments) {
    if (segment.type === "text") {
      for (const piece of chunkSlackMessage(segment.text, limit)) {
        const pieceBlocks = buildSectionBlocks(piece).length;
        if (parts.length && (proseLength + piece.length > limit || blockCount + pieceBlocks > MESSAGE_BLOCK_BUDGET)) flush();
        parts.push(piece);
        proseLength += piece.length;
        blockCount += pieceBlocks;
      }
      continue;
    }
    for (const table of splitTableForSlack(segment)) {
      const native = fitsNativeTable(table);
      const chars = native ? tableCharCount([table.header, ...table.rows]) : 0;
      const blocks = native ? 1 : buildTableCodeBlocks(table).length;
      if (parts.length && (tableChars + chars > MESSAGE_TABLE_CHAR_BUDGET || blockCount + blocks > MESSAGE_BLOCK_BUDGET)) flush();
      parts.push(serializeTable(table));
      tableChars += chars;
      blockCount += blocks;
    }
  }
  flush();
  return messages.length ? messages : [""];
}

// Slack rejects a `text` field over 4000 characters (msg_too_long), even
// when `blocks` carry the real content. Notifications and block-less
// clients read `text`, so a table message needs a short stand-in rather
// than the serialized table, which can run to TABLE_CHAR_BUDGET characters.
const SLACK_TEXT_LIMIT = 3800;
const TABLE_TEXT_PLACEHOLDER = "_(table attached)_";

export function buildSlackFallbackText(text, ...footers) {
  const body = String(text || "").trim();
  const segments = extractSlackSegments(body);
  let prose = segments
    .map((segment) => (segment.type === "table" ? TABLE_TEXT_PLACEHOLDER : segment.text.trim()))
    .filter(Boolean)
    .join("\n\n");
  const footerText = footers.filter(Boolean).join("\n");
  const budget = SLACK_TEXT_LIMIT - (footerText ? footerText.length + 2 : 0);
  if (prose.length > budget) prose = `${chunkSlackMessage(prose, budget - 1)[0]}…`;
  return appendFooters(prose, ...footers);
}

export function buildSlackBlocks(text, ...footers) {
  // Optional leading options object: buildSlackBlocks(text, { allowNativeTable }, ...footers)
  const options = footers.length && typeof footers[0] === "object" && footers[0] !== null
    ? footers.shift()
    : {};
  const body = String(text || "").trim();
  const footerText = footers.filter(Boolean);
  if (!body && !footerText.length) return undefined;

  const segments = extractSlackSegments(body);
  const hasTable = segments.some((segment) => segment.type === "table");
  if (!hasTable && (!body || body.length > MAX_BLOCK_TEXT_LENGTH || !footerText.length)) return undefined;

  const blocks = [];
  // Every table that fits renders natively wherever it sits, until the
  // message's table character budget runs out; later tables fall back to
  // aligned code blocks. Callers posting long replies should split them first
  // with planSlackReply. allowNativeTable === false forces code blocks.
  let tableBudget = options.allowNativeTable === false ? 0 : MESSAGE_TABLE_CHAR_BUDGET;

  for (const segment of segments) {
    if (segment.type === "text") {
      blocks.push(...buildSectionBlocks(segment.text));
      continue;
    }

    // A table over Slack's limits falls back to code blocks rather than
    // losing rows or failing the whole post.
    const chars = tableCharCount([segment.header, ...segment.rows]);
    if (fitsNativeTable(segment) && chars <= tableBudget) {
      blocks.push(buildTableAttachment(segment));
      tableBudget -= chars;
    } else {
      blocks.push(...buildTableCodeBlocks(segment));
    }
  }

  if (!blocks.length && body) {
    blocks.push(...buildSectionBlocks(body));
  }

  const footerBlock = footerText.length
    ? {
      type: "context",
      elements: footerText.map((footer) => ({
        type: "mrkdwn",
        text: footer,
      })),
    }
    : null;

  const capped = capBlockCount(blocks, footerBlock);
  return capped.length ? capped : undefined;
}
