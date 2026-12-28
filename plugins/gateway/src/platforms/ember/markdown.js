// Markdown → the HTML subset Ember keeps for a message (Rails' safe list plus
// the editor's table tags). Ember autolinks bare URLs itself.

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w#+.-]*)/;
const HEADING = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
const SUBTEXT = /^-#\s+(.*)$/;

export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeHref(url) {
  const trimmed = String(url || "").trim();
  return /^(https?:\/\/|mailto:)/i.test(trimmed) ? trimmed : null;
}

/** Inline Markdown (code, links, bold, italic, strikethrough) on one line of text. */
export function renderInline(text, slots = []) {
  const hold = (html) => `\u0000${slots.push(html) - 1}\u0000`;
  let out = String(text ?? "")
    .replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _ticks, code) => hold(`<code>${escapeHtml(code.trim() || code)}</code>`))
    .replace(/\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (match, label, url) => {
      const href = safeHref(url);
      return href ? hold(`<a href="${escapeHtml(href)}">${renderInline(label, slots)}</a>`) : match;
    })
    // <@user id> becomes an Ember mention, which Ember resolves (and drops if it names nobody).
    .replace(/<@([A-Za-z0-9]{6,32})>/g, (_m, id) => hold(`<action-text-attachment content-type="application/vnd.campfire.mention" sgid="${id}"></action-text-attachment>`))
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/gi, (_m, url) => hold(`<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`))
    // Bare URLs pass through untouched so emphasis rules never split them.
    .replace(/\bhttps?:\/\/[^\s<>]+[^\s<>.,;:!?)\]'"]/gi, (url) => hold(escapeHtml(url)));
  out = escapeHtml(out)
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1<strong>$2</strong>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*]*?[^\s*])\*(?![*\w])/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?=[^\s_])([^_]*?[^\s_])_(?!\w)/g, "$1<em>$2</em>");
  return out.replace(/\u0000(\d+)\u0000/g, (_m, index) => slots[Number(index)]);
}

function splitTableRow(line) {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  return row.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function renderTable(lines) {
  const header = splitTableRow(lines[0]);
  const rows = lines.slice(2).map(splitTableRow);
  const cells = (row, tag) => header.map((_h, i) => `<${tag}>${renderInline(row[i] ?? "")}</${tag}>`).join("");
  const body = rows.length ? `<tbody>${rows.map((row) => `<tr>${cells(row, "td")}</tr>`).join("")}</tbody>` : "";
  return `<table><thead><tr>${cells(header, "th")}</tr></thead>${body}</table>`;
}

function indentOf(line) {
  return line.match(/^\s*/)[0].replace(/\t/g, "    ").length;
}

// One list (ordered or not) starting at lines[start]; returns its HTML and the index after it.
function renderList(lines, start) {
  const first = LIST_ITEM.exec(lines[start]);
  const baseIndent = indentOf(first[1]);
  const ordered = /\d/.test(first[2]);
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const item = LIST_ITEM.exec(line);
    if (item && indentOf(item[1]) === baseIndent && /\d/.test(item[2]) === ordered) {
      items.push([item[3]]);
      i += 1;
      continue;
    }
    if (!items.length) break;
    if (line.trim() === "") {
      // A blank line continues the list only when indented content follows it.
      const next = lines[i + 1];
      if (next !== undefined && next.trim() !== "" && indentOf(next) > baseIndent) {
        items[items.length - 1].push("");
        i += 1;
        continue;
      }
      break;
    }
    if (indentOf(line) > baseIndent) {
      items[items.length - 1].push(line.slice(Math.min(indentOf(line), baseIndent + 2)));
      i += 1;
      continue;
    }
    break;
  }
  const tag = ordered ? "ol" : "ul";
  const startAttr = ordered && Number.parseInt(first[2], 10) !== 1 ? ` start="${Number.parseInt(first[2], 10)}"` : "";
  const html = items.map((itemLines) => {
    const [head, ...rest] = itemLines;
    const nested = rest.length ? renderBlocks(rest) : "";
    return `<li>${renderInline(head)}${nested}</li>`;
  }).join("");
  return { html: `<${tag}${startAttr}>${html}</${tag}>`, next: i };
}

// Ember's CSS zeroes block margins, so top-level blocks get an explicit blank
// paragraph (what its own editor emits for a blank line) to keep a visual gap.
const SPACER = "<p><br></p>";
const STRUCTURAL_KINDS = new Set(["list", "pre", "table", "quote"]);

function needsSpacer(prev, curr, blankBetween) {
  if (prev === "hr" || curr === "hr" || prev === "heading") return false;
  return blankBetween || STRUCTURAL_KINDS.has(prev);
}

// `top` is false inside quotes and list items, where no spacers are added.
function renderBlocks(lines, top = false) {
  const out = [];
  let i = 0;
  let prevKind = null;
  let blankBetween = false;
  const push = (kind, html) => {
    if (top && prevKind && needsSpacer(prevKind, kind, blankBetween)) out.push(SPACER);
    out.push(html);
    prevKind = kind;
    blankBetween = false;
  };
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") { blankBetween = true; i += 1; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const body = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) body.push(lines[i++]);
      i += 1;
      const lang = fence[2] ? ` data-language="${escapeHtml(fence[2])}"` : "";
      push("pre", `<pre${lang}>${escapeHtml(body.join("\n"))}</pre>`);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      push("heading", `<h4>${renderInline(heading[1])}</h4>`);
      i += 1;
      continue;
    }

    const subtext = SUBTEXT.exec(line);
    if (subtext) {
      const small = [];
      while (i < lines.length && SUBTEXT.test(lines[i])) small.push(renderInline(SUBTEXT.exec(lines[i++])[1]));
      push("subtext", `<p><small>${small.join("<br>")}</small></p>`);
      continue;
    }

    if (HR.test(line)) {
      push("hr", "<hr>");
      i += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      const quoted = [];
      while (i < lines.length && QUOTE.test(lines[i])) quoted.push(QUOTE.exec(lines[i++])[1]);
      push("quote", `<blockquote>${renderBlocks(quoted)}</blockquote>`);
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const { html, next } = renderList(lines, i);
      push("list", html);
      i = next;
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const table = [line, lines[i + 1]];
      i += 2;
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) table.push(lines[i++]);
      push("table", renderTable(table));
      continue;
    }

    const paragraph = [];
    while (i < lines.length && lines[i].trim() !== "" && !FENCE.test(lines[i]) && !HEADING.test(lines[i])
      && !QUOTE.test(lines[i]) && !HR.test(lines[i]) && !SUBTEXT.test(lines[i])
      && !(paragraph.length && LIST_ITEM.test(lines[i]))) {
      paragraph.push(renderInline(lines[i].trim()));
      i += 1;
    }
    push("p", `<p>${paragraph.join("<br>")}</p>`);
  }
  return out.join("");
}

/** Render agent Markdown as Ember message HTML. */
export function markdownToEmberHtml(markdown) {
  const text = String(markdown ?? "").replace(/\r\n?/g, "\n");
  return renderBlocks(text.split("\n"), true);
}

/**
 * Split Markdown into chunks of at most `limit` characters at block
 * boundaries; a code fence cut across chunks is closed and reopened.
 */
export function splitEmberMarkdown(markdown, limit = 9000) {
  const text = String(markdown ?? "").trim();
  if (text.length <= limit) return text ? [text] : [];
  const chunks = [];
  let current = [];
  let size = 0;
  let openFence = null;
  const flush = () => {
    if (!current.length) return;
    if (openFence) current.push(openFence.marker);
    chunks.push(current.join("\n").trim());
    current = openFence ? [openFence.line] : [];
    size = current.reduce((n, l) => n + l.length + 1, 0);
  };
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index];
    // Hard-wrap a single line longer than the limit.
    while (line.length > limit - 20) {
      if (size) flush();
      current.push(line.slice(0, limit - 20));
      size = limit;
      flush();
      line = line.slice(limit - 20);
    }
    const reserve = openFence ? openFence.marker.length + 1 : 0;
    if (size + line.length + 1 + reserve > limit) {
      // Prefer breaking at the last blank line outside a fence in this chunk.
      const blank = openFence ? -1 : current.lastIndexOf("");
      if (blank > 0) {
        const carry = current.slice(blank + 1);
        current = current.slice(0, blank);
        flush();
        current = carry;
        size = carry.reduce((n, l) => n + l.length + 1, 0);
      } else {
        flush();
      }
    }
    const fence = FENCE.exec(line);
    if (fence) openFence = openFence ? (line.trim().startsWith(openFence.marker) ? null : openFence) : { marker: fence[1], line };
    current.push(line);
    size += line.length + 1;
  }
  if (current.length) chunks.push(current.join("\n").trim());
  return chunks.filter(Boolean);
}
