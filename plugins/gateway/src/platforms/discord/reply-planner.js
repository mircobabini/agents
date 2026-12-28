import { extractMarkdownSegments } from "../../runtime/markdown-tables.js";

// Keep table lines within 60 characters for readable mobile code blocks.
const TABLE_LINE_WIDTH = 60;
const TABLE_COLUMN_WIDTH = 20;
const COLUMN_SEPARATOR = " | ";

function splitText(text, limit) {
  const chunks = [];
  let remaining = text;
  while (remaining.length > limit) {
    let end = remaining.lastIndexOf("\n\n", limit - 2);
    if (end >= limit * 0.5) end += 2;
    else {
      end = remaining.lastIndexOf("\n", limit - 1);
      if (end >= limit * 0.5) end += 1;
      else {
        end = remaining.lastIndexOf(" ", limit - 1);
        end = end >= limit * 0.5 ? end + 1 : limit;
      }
    }
    // Keep UTF-16 surrogate pairs together at hard boundaries.
    if (/[\uD800-\uDBFF]/.test(remaining[end - 1]) && /[\uDC00-\uDFFF]/.test(remaining[end])) end -= 1;
    chunks.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function splitCode(segment, limit) {
  const longestRun = Math.max(0, ...(segment.content.match(/`+/g) || []).map((run) => run.length));
  const closing = "`".repeat(Math.max(3, longestRun + 1));
  const opening = closing + segment.opening.trimStart().slice(segment.marker.length);
  const text = `${opening}\n${segment.content}\n${closing}`;
  if (text.length <= limit) return [text];
  const budget = limit - opening.length - closing.length - 2;
  if (budget < 2) return splitText(text, limit);
  const pieces = splitText(segment.content, budget);
  return (pieces.length ? pieces : [""]).map((piece) => `${opening}\n${piece}\n${closing}`);
}

function cellText(cell) {
  return String(cell || "")
    .replace(/\\\|/g, "|")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/\s+/g, " ");
}

function wrapCell(text, width) {
  const lines = [];
  let remaining = text;
  while (remaining.length > width) {
    let end = width;
    if (/[\uD800-\uDBFF]/.test(remaining[end - 1]) && /[\uDC00-\uDFFF]/.test(remaining[end])) end -= 1;
    // A two-unit character needs a whole line even in a one-character column.
    if (!end) end = 2;
    lines.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  lines.push(remaining);
  return lines;
}

export function renderDiscordTable(table, { limit = 1900 } = {}) {
  const header = table.header.map(cellText);
  const rows = table.rows.map((row) => row.map(cellText));
  const lineWidth = Math.min(TABLE_LINE_WIDTH, Math.floor((limit - 10) / 3));
  const desired = header.map((cell, index) => Math.min(TABLE_COLUMN_WIDTH,
    Math.max(1, cell.length, ...rows.map((row) => (row[index] || "").length))));
  const groups = [];
  let index = 1;
  do {
    const columns = [0];
    let width = desired[0] + 4;
    while (index < header.length) {
      const nextWidth = width + COLUMN_SEPARATOR.length + desired[index];
      if (columns.length > 1 && nextWidth > lineWidth) break;
      columns.push(index++);
      width = nextWidth;
    }
    groups.push(columns);
  } while (index < header.length);

  const blocks = [];
  for (const columns of groups) {
    const cap = Math.max(2, Math.floor((lineWidth - 4 - COLUMN_SEPARATOR.length * (columns.length - 1)) / columns.length));
    const fits = columns.reduce((sum, column) => sum + desired[column], 4 + COLUMN_SEPARATOR.length * (columns.length - 1)) <= lineWidth;
    const widths = columns.map((column) => fits ? desired[column] : Math.min(cap, desired[column]));
    const format = (cells) => `| ${cells.map((cell, i) => {
      const width = widths[i];
      const alignment = table.alignments[columns[i]];
      if (alignment === "right") return cell.padStart(width);
      if (alignment === "center") return cell.padStart(cell.length + Math.floor((width - cell.length) / 2)).padEnd(width);
      return cell.padEnd(width);
    }).join(COLUMN_SEPARATOR)} |`;
    const headings = columns.map((column, i) => {
      const text = header[column];
      if (text.length <= widths[i]) return text;
      const clipped = text.slice(0, widths[i] - 1).replace(/[\uD800-\uDBFF]$/, "");
      return `${clipped}…`;
    });
    const head = [format(headings), format(widths.map((width) => "-".repeat(width)))];
    const fence = (lines) => ["```", ...head, ...lines, "```"].join("\n");
    let lines = [];
    let length = fence([]).length;
    for (const row of rows) {
      const cells = columns.map((column, i) => wrapCell(row[column] || "", widths[i]));
      const height = Math.max(...cells.map((cell) => cell.length));
      for (let line = 0; line < height; line += 1) {
        const formatted = format(cells.map((cell) => cell[line] || ""));
        if (lines.length && length + formatted.length + 1 > limit) {
          blocks.push(fence(lines));
          lines = [];
          length = fence([]).length;
        }
        lines.push(formatted);
        length += formatted.length + 1;
      }
    }
    if (lines.length || !rows.length) blocks.push(fence(lines));
  }
  return blocks;
}

export function planDiscordReply(markdown, { limit = 1900, footers = [] } = {}) {
  if (!Number.isInteger(limit) || limit < 46) throw new RangeError("Reply limit must be an integer of at least 46");
  const footer = footers.filter(Boolean).join("\n");
  const messages = [];
  // Segments are paragraph-separated on purpose.
  const append = (piece) => {
    const last = messages.length - 1;
    if (last >= 0 && messages[last].length + piece.length + 2 <= limit) messages[last] += `\n\n${piece}`;
    else messages.push(piece);
  };
  for (const segment of extractMarkdownSegments(markdown)) {
    const pieces = segment.type === "table"
      ? renderDiscordTable(segment, { limit })
      : segment.type === "code" ? splitCode(segment, limit) : splitText(segment.text, limit);
    for (const piece of pieces) append(piece);
  }
  // Oversized footers split rather than abort a reply the model already produced.
  for (const piece of footer ? splitText(footer, limit) : []) append(piece);
  const cleaned = messages.map((message) => message.replace(/^\n+|\n+$/g, "")).filter((message) => message.trim());
  // Empty input still yields one (empty) message.
  return cleaned.length ? cleaned : [""];
}

export function suppressed(content) {
  return { content, allowedMentions: { parse: [], repliedUser: false } };
}

export async function deliverDiscordReply({ channel, placeholder, finalDelivery, messages, notifyUserId, logger = console, placeholderDeleteLogPrefix = "[agents-gateway] discord" }) {
  let firstReplyId = null;
  let deliveredCount = 0;
  for (const [index, content] of messages.entries()) {
    try {
      if (index === 0 && placeholder) {
        let posted;
        if (finalDelivery === "repost") {
          try {
            posted = await channel.send(suppressed(content));
          } catch (error) {
            logger.warn?.(`[agents-gateway] Discord reply repost failed: ${error.message}`);
            posted = null;
          }
        }
        if (posted) {
          firstReplyId = posted.id;
          await placeholder.delete().catch((error) => {
            logger.log?.(`${placeholderDeleteLogPrefix} placeholder delete failed: ${error.message}`);
          });
        } else {
          try {
            await placeholder.edit(suppressed(content));
            firstReplyId = placeholder.id;
          } catch (error) {
            logger.warn?.(`[agents-gateway] Discord reply edit failed: ${error.message}`);
            const sent = await channel.send(suppressed(content));
            firstReplyId = sent.id;
            await placeholder.delete().catch((error) => {
              logger.warn?.(`${placeholderDeleteLogPrefix} placeholder delete failed: ${error.message}`);
            });
          }
        }
      } else {
        const payload = suppressed(content);
        if (index === 0 && !placeholder && notifyUserId) {
          const prefix = `<@${notifyUserId}> `;
          let body = content;
          if (prefix.length + body.length > 2000) {
            const budget = 2000 - prefix.length;
            const boundary = body.lastIndexOf("\n", budget);
            let end = boundary >= 0 ? boundary : budget;
            // Keep surrogate pairs together when no line boundary fits.
            if (/[\uD800-\uDBFF]/.test(body[end - 1]) && /[\uDC00-\uDFFF]/.test(body[end])) end -= 1;
            body = body.slice(0, end);
          }
          payload.content = prefix + body;
          payload.allowedMentions.users = [notifyUserId];
        }
        const sent = await channel.send(payload);
        if (index === 0) firstReplyId = sent.id;
      }
      deliveredCount += 1;
    } catch (error) {
      logger.error?.(`[agents-gateway] failed to post Discord reply: ${error.message}`);
      if (index === 0) return { firstReplyId: null, incomplete: true, deliveredCount };
    }
  }
  return { firstReplyId, incomplete: deliveredCount < messages.length, deliveredCount };
}
