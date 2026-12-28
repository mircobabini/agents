// Configurable URL guards for web_fetch and plugin read tools.
// Redirects matching URLs to dedicated authenticated tools or blocks login-gated fetches.

const VALID_WHEN_UNAVAILABLE = new Set(["block", "fetch"]);

/**
 * Strip Slack link wrappers (`<url>`, `<url|label>`), trailing encoded `%3E` / `>`,
 * and surrounding whitespace before matching or echoing a URL.
 */
export function cleanGuardUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  let cleaned = rawUrl.trim();
  if (cleaned.startsWith("<")) {
    cleaned = cleaned.slice(1);
    if (cleaned.endsWith(">")) cleaned = cleaned.slice(0, -1);
    const pipeIdx = cleaned.indexOf("|");
    if (pipeIdx !== -1) cleaned = cleaned.slice(0, pipeIdx);
    cleaned = cleaned.trim();
  }
  cleaned = cleaned.replace(/(?:%3e|>|\s)+$/gi, "").trim();
  return cleaned;
}

function normalizeGuardTools(guard) {
  if (Array.isArray(guard.tools)) {
    return guard.tools.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof guard.tool === "string" && guard.tool.trim()) {
    return [guard.tool.trim()];
  }
  return [];
}

/**
 * Validate optional `tools.url_guards` entries at config load so malformed
 * patterns or options fail startup instead of silently failing to guard URLs.
 */
export function validateUrlGuardsConfig(config, { where = "deployment config" } = {}) {
  const guards = config?.tools?.url_guards;
  if (guards === undefined || guards === null) return;

  const fail = (message) => { throw new Error(`Invalid tools.url_guards config in ${where}: ${message}`); };

  if (!Array.isArray(guards)) fail("`tools.url_guards` must be a list.");

  guards.forEach((entry, index) => {
    const at = `tools.url_guards[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail(`${at} must be a mapping.`);
    }
    if (typeof entry.match !== "string" || !entry.match.trim()) {
      fail(`${at}.match is required and must be a non-empty string.`);
    }
    try {
      new RegExp(entry.match, "i");
    } catch (error) {
      fail(`${at}.match is not a valid regex (${error.message}).`);
    }

    const hasTools = entry.tools !== undefined;
    const hasTool = entry.tool !== undefined;
    if (!hasTools && !hasTool) {
      fail(`${at} must define a non-empty \`tools\` list or \`tool\` string.`);
    }
    if (hasTools) {
      if (!Array.isArray(entry.tools) || !entry.tools.length) {
        fail(`${at}.tools must be a non-empty list of strings.`);
      }
      for (const name of entry.tools) {
        if (typeof name !== "string" || !name.trim()) {
          fail(`${at}.tools entries must be non-empty strings.`);
        }
      }
    }
    if (hasTool && (typeof entry.tool !== "string" || !entry.tool.trim())) {
      fail(`${at}.tool must be a non-empty string.`);
    }

    if (entry.label !== undefined && typeof entry.label !== "string") {
      fail(`${at}.label must be a string when present.`);
    }
    if (entry.reason !== undefined && typeof entry.reason !== "string") {
      fail(`${at}.reason must be a string when present.`);
    }
    if (entry.when_unavailable !== undefined) {
      if (
        typeof entry.when_unavailable !== "string"
        || !VALID_WHEN_UNAVAILABLE.has(entry.when_unavailable.trim().toLowerCase())
      ) {
        fail(`${at}.when_unavailable must be "block" or "fetch", got "${entry.when_unavailable}".`);
      }
    }
  });
}

/**
 * Evaluate `rawUrl` against configured URL guards using the turn's post-ACL
 * allowed tool set. Returns `null` to permit normal fetching, or a guard
 * decision `{ blocked: true, available, tools, label, message }`.
 */
export function evaluateUrlGuard(rawUrl, guards, allowedToolNames) {
  if (!Array.isArray(guards) || !guards.length) return null;
  const cleanedUrl = cleanGuardUrl(rawUrl);
  if (!cleanedUrl) return null;

  const candidates = [cleanedUrl];
  try {
    const parsedHref = new URL(cleanedUrl).href;
    if (parsedHref && parsedHref !== cleanedUrl) candidates.push(parsedHref);
  } catch {
    // Keep the cleaned raw URL when WHATWG URL parsing fails.
  }

  const allowed = allowedToolNames instanceof Set
    ? allowedToolNames
    : Array.isArray(allowedToolNames)
      ? new Set(allowedToolNames)
      : allowedToolNames;

  for (const guard of guards) {
    if (!guard || typeof guard !== "object" || typeof guard.match !== "string" || !guard.match.trim()) continue;
    const regex = new RegExp(guard.match, "i");
    if (!candidates.some((candidate) => regex.test(candidate))) continue;

    const guardTools = normalizeGuardTools(guard);
    const availableTools = guardTools.filter((name) => Boolean(allowed?.has(name)));
    const available = availableTools.length > 0;
    const whenUnavailable = typeof guard.when_unavailable === "string"
      ? guard.when_unavailable.trim().toLowerCase()
      : "block";

    if (!available && whenUnavailable === "fetch") return null;

    const label = typeof guard.label === "string" && guard.label.trim() ? guard.label.trim() : undefined;
    const reason = typeof guard.reason === "string" && guard.reason.trim() ? guard.reason.trim() : undefined;

    if (available) {
      const message = `Don't use web_fetch or read_url for this ${label || "URL"}. Call ${availableTools.join(" or ")} with url=${cleanedUrl} instead${reason ? ` (${reason})` : ""}. If that tool isn't available, tell the user you can't open this URL here.`;
      return { blocked: true, available: true, tools: availableTools, label, message };
    }

    const message = `This ${label || "URL"} needs a login you don't have in this conversation. Tell the user you can't open it from here. Don't guess at its contents or retry with another fetch tool.`;
    return { blocked: true, available: false, tools: guardTools, label, message };
  }

  return null;
}
