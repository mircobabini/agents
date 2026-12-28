// Callers can allow unescaped pipes to terminate a code span.
function codeSpanEnd(text, start, protectCodePipes) {
  if (protectCodePipes) {
    const delimiter = text.slice(start).match(/^`+/)[0];
    const tail = text.slice(start + delimiter.length);
    for (const match of tail.matchAll(/`+/g)) {
      if (match[0].length === delimiter.length) return start + delimiter.length + match.index + delimiter.length - 1;
    }
    return -1;
  }
  for (let j = start + 1; j < text.length; j += 1) {
    if (text[j] === "`") return j;
    if (text[j] === "|" && text[j - 1] !== "\\") return -1;
  }
  return -1;
}

// Escaped pipes, code spans and caller-defined angle tokens stay in their cells.
export function splitOnColumnPipes(line, { tokenOpen, protectCodePipes = true } = {}) {
  const text = String(line || "");
  const parts = [];
  let current = "";
  let inAngle = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === "\\" && text[i + 1] === "|") {
      current += "\\|";
      i += 1;
      continue;
    }
    if (char === "`" && !inAngle) {
      const end = codeSpanEnd(text, i, protectCodePipes);
      if (end !== -1) {
        current += text.slice(i, end + 1);
        i = end;
        continue;
      }
    } else if (char === "<" && !inAngle && tokenOpen?.test(text.slice(i, i + 10))) {
      inAngle = true;
    } else if (char === ">" && inAngle) {
      inAngle = false;
    }
    if (char === "|" && !inAngle) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  // An unclosed `<` means the guess was wrong: split naively.
  if (inAngle) return text.split(/(?<!\\)\|/);
  return parts;
}

export function isPipeTableRow(line, options) {
  const trimmed = String(line || "").trim();
  return trimmed.startsWith("|") && trimmed.endsWith("|") && splitOnColumnPipes(trimmed, options).length > 3;
}

export function parseTableRow(line, options) {
  const parts = splitOnColumnPipes(String(line || "").trim(), options);
  if (parts.length > 1 && parts[0].trim() === "") parts.shift();
  if (parts.length > 1 && parts.at(-1).trim() === "") parts.pop();
  return parts.map((cell) => cell.trim());
}

export function parseAlignments(separatorLine, columnCount, options) {
  return parseTableRow(separatorLine, options).slice(0, columnCount).map((cell) => {
    const trimmed = cell.trim();
    const left = trimmed.startsWith(":");
    const right = trimmed.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

export function isSeparatorRow(line, options) {
  if (!isPipeTableRow(line, options)) return false;
  const cells = parseTableRow(line, options);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

export function normalizeTableRows(rows, columnCount, options) {
  return rows.map((row) => {
    const cells = parseTableRow(row, options).slice(0, columnCount);
    while (cells.length < columnCount) cells.push("");
    return cells;
  });
}

export function extractMarkdownSegments(markdown, { fencedCode = true, trimText = false, ...options } = {}) {
  const lines = String(markdown || "").split("\n");
  const segments = [];
  let textBuffer = [];
  let i = 0;
  let inCodeFence = false;

  const flushText = () => {
    const buffered = textBuffer.join("\n");
    const text = trimText ? buffered.trim() : buffered.replace(/^\n+|\n+$/g, "");
    if (text.trim()) segments.push({ type: "text", text });
    textBuffer = [];
  };

  while (i < lines.length) {
    const current = lines[i];
    const next = lines[i + 1];
    const opening = fencedCode && current.match(/^\s*(`{3,}|~{3,})(.*)$/);
    // Inline marker spans are prose, not opening fences.
    const validOpening = opening && !opening[2].includes(opening[1][0] === "`" ? "`" : opening[1]);
    if (validOpening) {
      flushText();
      const start = i;
      const marker = opening[1];
      i += 1;
      while (i < lines.length) {
        const closing = lines[i].trim();
        if (closing.startsWith(marker) && new RegExp(`^${marker[0]}{${marker.length},}\\s*$`).test(closing)) break;
        i += 1;
      }
      const closed = i < lines.length;
      segments.push({
        type: "code",
        text: lines.slice(start, closed ? i + 1 : i).join("\n"),
        opening: current,
        marker,
        closing: closed ? lines[i] : marker,
        content: lines.slice(start + 1, i).join("\n"),
        closed,
      });
      if (closed) i += 1;
      continue;
    }
    if (!fencedCode && current.trim().startsWith("```")) {
      inCodeFence = !inCodeFence;
      textBuffer.push(current);
      i += 1;
      continue;
    }

    if (isPipeTableRow(current, options) && isSeparatorRow(next, options)) {
      if (inCodeFence) {
        textBuffer.push(current);
        i += 1;
        continue;
      }
      flushText();
      const header = parseTableRow(current, options);
      const alignments = parseAlignments(next, header.length, options);
      const bodyRows = [];
      i += 2;
      while (i < lines.length && isPipeTableRow(lines[i], options)) {
        bodyRows.push(lines[i]);
        i += 1;
      }
      segments.push({
        type: "table",
        header,
        alignments,
        rows: normalizeTableRows(bodyRows, header.length, options),
        source: [current, next, ...bodyRows].join("\n"),
      });
      continue;
    }

    textBuffer.push(current);
    i += 1;
  }

  flushText();
  return segments;
}
