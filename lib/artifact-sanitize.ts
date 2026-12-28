/**
 * Post-processing sanitizer for LLM-generated artifact content.
 * Runs file-type-aware fixers to correct common generation errors
 * (duplicated tags, unclosed structures, etc.) before content is saved.
 */

// ── File-type detection ──

type FileType = "html" | "css" | "js" | "svg" | "markdown" | "other";

const EXT_MAP: Record<string, FileType> = {
  ".html": "html",
  ".htm": "html",
  ".svg": "svg",
  ".css": "css",
  ".js": "js",
  ".ts": "js",
  ".jsx": "js",
  ".tsx": "js",
  ".md": "markdown",
  ".mdx": "markdown",
};

function detectFileType(path: string, contentType?: string): FileType {
  if (contentType === "html" || contentType === "text/html") return "html";
  if (contentType === "svg" || contentType === "image/svg+xml") return "svg";
  if (contentType === "css" || contentType === "text/css") return "css";
  if (contentType === "javascript" || contentType === "application/javascript") return "js";
  if (contentType === "markdown" || contentType === "text/markdown") return "markdown";

  const dot = path.lastIndexOf(".");
  if (dot >= 0) {
    const ext = path.slice(dot).toLowerCase();
    if (ext in EXT_MAP) return EXT_MAP[ext];
  }

  return "other";
}

// ── HTML / SVG fixers ──

/** Fix <<tagname tagname> → <tagname> and <<tagname>> → <tagname> */
function fixDuplicatedOpenTags(content: string): string {
  // <<divdiv> or <<divdiv ...>
  content = content.replace(/<<(\w+)\1(\s[^>]*)?\s*>/g, "<$1$2>");
  // <<div>> (double brackets, no word dup)
  content = content.replace(/<<(\w+)((?:\s[^>]*)?)>>/g, "<$1$2>");
  return content;
}

/** Fix </tagname tagname> → </tagname> */
function fixDuplicatedCloseTags(content: string): string {
  return content.replace(/<\/(\w+)\1\s*>/g, "</$1>");
}

/** Fix <tag<tag or </tag</tag stuttering */
function fixStutteredTags(content: string): string {
  // <div<div → <div  and </div</div → </div
  content = content.replace(/<(\/?\w+)<\1/g, "<$1");
  return content;
}

/** Remove duplicate <!DOCTYPE html> declarations */
function fixDuplicateDoctype(content: string): string {
  const doctypePattern = /<!DOCTYPE\s+html\s*>/gi;
  let first = true;
  return content.replace(doctypePattern, (match) => {
    if (first) { first = false; return match; }
    return "";
  });
}

/** Remove duplicate <html>, <head>, <body> structural tags (keep first of each) */
function fixDuplicateStructuralTags(content: string): string {
  for (const tag of ["html", "head", "body"]) {
    // Opening: keep first, remove subsequent
    const openPattern = new RegExp(`(<${tag}(?:\\s[^>]*)?>)`, "gi");
    let firstOpen = true;
    content = content.replace(openPattern, (match) => {
      if (firstOpen) { firstOpen = false; return match; }
      return "";
    });
    // Closing: keep last, remove earlier ones
    const closePattern = new RegExp(`</${tag}\\s*>`, "gi");
    const closeMatches = [...content.matchAll(closePattern)];
    if (closeMatches.length > 1) {
      const keepIndex = closeMatches[closeMatches.length - 1].index;
      content = content.replace(closePattern, (match, offset: number) => {
        return offset === keepIndex ? match : "";
      });
    }
  }
  return content;
}

/** Auto-close unclosed tags at EOF (for truncated output) */
function fixUnclosedTagsAtEof(content: string): string {
  const voidElements = new Set([
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
  ]);

  const openPattern = /<(\w+)(?:\s[^>]*)?>/g;
  const closePattern = /<\/(\w+)\s*>/g;

  const stack: string[] = [];

  // Track open/close through the document
  const allTags: Array<{ tag: string; closing: boolean; index: number }> = [];
  let m;
  while ((m = openPattern.exec(content)) !== null) {
    const tag = m[1].toLowerCase();
    if (!voidElements.has(tag)) {
      allTags.push({ tag, closing: false, index: m.index });
    }
  }
  while ((m = closePattern.exec(content)) !== null) {
    allTags.push({ tag: m[1].toLowerCase(), closing: true, index: m.index });
  }
  allTags.sort((a, b) => a.index - b.index);

  for (const t of allTags) {
    if (!t.closing) {
      stack.push(t.tag);
    } else {
      // Pop matching tag from stack (search from top)
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i] === t.tag) {
          stack.splice(i, 1);
          break;
        }
      }
    }
  }

  // Close remaining open tags in reverse order
  if (stack.length > 0 && stack.length <= 10) {
    const closers = stack.reverse().map((tag) => `</${tag}>`).join("\n");
    content = content.trimEnd() + "\n" + closers + "\n";
  }

  return content;
}

function sanitizeHtml(content: string): string {
  content = fixDuplicatedOpenTags(content);
  content = fixDuplicatedCloseTags(content);
  content = fixStutteredTags(content);
  content = fixDuplicateDoctype(content);
  content = fixDuplicateStructuralTags(content);
  content = fixUnclosedTagsAtEof(content);
  return content;
}

function sanitizeSvg(content: string): string {
  content = fixDuplicatedOpenTags(content);
  content = fixDuplicatedCloseTags(content);
  content = fixStutteredTags(content);
  // Deduplicate <svg> wrapper
  const svgOpen = /<svg[\s>]/gi;
  const svgMatches = [...content.matchAll(svgOpen)];
  if (svgMatches.length > 1) {
    let first = true;
    content = content.replace(/<svg(\s[^>]*)?>/, (match) => {
      if (first) { first = false; return match; }
      return "";
    });
  }
  content = fixUnclosedTagsAtEof(content);
  return content;
}

// ── CSS fixers ──

/** Fix unclosed braces at EOF */
function sanitizeCss(content: string): string {
  const opens = (content.match(/{/g) || []).length;
  const closes = (content.match(/}/g) || []).length;
  const missing = opens - closes;
  if (missing > 0 && missing <= 5) {
    content = content.trimEnd() + "\n" + "}\n".repeat(missing);
  }
  return content;
}

// ── Main entry point ──

export function sanitizeArtifact(content: string, path: string, contentType?: string): string {
  if (!content) return content;

  const fileType = detectFileType(path, contentType);

  switch (fileType) {
    case "html":
      return sanitizeHtml(content);
    case "svg":
      return sanitizeSvg(content);
    case "css":
      return sanitizeCss(content);
    default:
      // For all file types, still check for duplicated tags (models sometimes
      // generate HTML-like corruption even in non-HTML files)
      content = fixDuplicatedOpenTags(content);
      content = fixDuplicatedCloseTags(content);
      content = fixStutteredTags(content);
      return content;
  }
}
