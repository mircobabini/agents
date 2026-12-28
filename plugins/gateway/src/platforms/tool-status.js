// Tool/model footers and the in-progress line, shared by chat platforms that
// differ only in emoji syntax and label decoration.

/** "read_file" → "Read File"; "mcp__srv__do_x" → "Srv.Do X". */
export function prettifyToolName(name) {
  const raw = String(name || "").trim();
  if (!raw) return "";
  if (raw.startsWith("mcp__")) {
    return raw.split("__").filter(Boolean).slice(1).map(prettifyToolName).join(".");
  }
  return raw.split("_").filter(Boolean).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

export function appendFooters(text, ...footers) {
  const body = String(text || "").trim();
  const footerText = footers.filter(Boolean).join("\n");
  return footerText ? `${body}\n\n${footerText}` : body;
}

/**
 * Footer/progress builders for one platform.
 * @param {object} opts
 * @param {Record<string, string>} opts.emojiMap tool name → emoji
 * @param {string} opts.fallbackEmoji emoji for tools not in the map
 * @param {string} [opts.footerPrefix] prepended to the "Tools:"/"Model:" lines
 * @param {string} opts.thinkingEmoji leads the progress line
 * @param {string} opts.ellipsis "Thinking" suffix and running-tool marker
 */
export function createToolStatusFormatter({ emojiMap, fallbackEmoji, footerPrefix = "", thinkingEmoji, ellipsis }) {
  const emojiFor = (tool) => emojiMap[tool] || fallbackEmoji;

  function buildToolsFooter(toolsUsed = []) {
    const uniqueTools = [...new Set((toolsUsed || []).filter(Boolean))];
    if (!uniqueTools.length) return "";
    const labels = uniqueTools.slice(0, 8).map((tool) => `${emojiFor(tool)} ${prettifyToolName(tool)}`);
    const suffix = uniqueTools.length > labels.length ? `  •  +${uniqueTools.length - labels.length} more` : "";
    return `${footerPrefix}Tools: ${labels.join("  •  ")}${suffix}`;
  }

  function buildModelFooter(result = {}) {
    if (!result.model) return "";
    const tier = result.tier ? `  •  Tier: ${result.tier}` : "";
    return `${footerPrefix}Model: ${result.model}${tier}`;
  }

  function buildProgressLine(toolEvents = []) {
    if (!toolEvents.length) return `${thinkingEmoji} Thinking${ellipsis}`;
    const latestByTool = new Map();
    for (const event of toolEvents) latestByTool.set(event.name, event);
    const labels = [...latestByTool.values()].slice(-5).map((event) => {
      const status = event.status === "done" ? "✓" : event.status === "error" ? "✗" : ellipsis;
      return `${emojiFor(event.name)} ${prettifyToolName(event.name)} ${status}`;
    });
    return `${thinkingEmoji} ${labels.join("  •  ")}`;
  }

  return { buildToolsFooter, buildModelFooter, buildProgressLine };
}
