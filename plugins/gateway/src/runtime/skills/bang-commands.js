import { discoverSkills, loadSkill } from "./discover.js";
import { canRunSkill, isSkillAllowed } from "./acl-skills.js";
import { start as startRunner, stop as stopRunner } from "./runner.js";
import { stripProviderAttribution } from "../provider-attribution.js";

const BANG_RE = /^!(skills?|workflows?)\b/i;

// Users routinely paste bang commands wrapped in `inline code` or ```fences```,
// which puts a backtick before the "!" and can split KEY=value pairs across
// the markup boundary. Strip all backticks before detection and parsing.
export function stripCodeMarkup(text) {
  const noTicks = String(text || "").replace(/`+/g, " ").trim();
  return stripProviderAttribution(noTicks).replace(/\s+/g, " ").trim();
}

export function isBangCommand(text) {
  return BANG_RE.test(stripCodeMarkup(text));
}

function normalizeSlackLinks(text) {
  return String(text || "").replace(/<(https?:\/\/[^|>]+)(?:\|[^>]*)?>/g, "$1");
}

export function tokenizeArgs(input) {
  const out = [];
  let token = "";
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else token += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (token) { out.push(token); token = ""; }
      continue;
    }
    token += ch;
  }
  if (token) out.push(token);
  return out;
}

export function parseSkillParams(argsStr, paramNames = []) {
  const params = {};
  // Slack markdown can wrap the "=" in bold/italic markers when users type
  // *URL=* or URL*=*value — strip asterisks touching "=" so KEY=value still
  // parses (caught in replay testing: params came back empty).
  const normalized = String(argsStr || "")
    .replace(/\*+=/g, "=")
    .replace(/=\*+/g, "=")
    .replace(/\*+([A-Z_]+)=/g, "$1=")
    .trim();
  if (!normalized) return params;

  const keyPattern = /(?:^|(?<=\s))([A-Z_]+)=/g;
  const boundaries = [];
  let m;
  while ((m = keyPattern.exec(normalized)) !== null) {
    boundaries.push({ key: m[1], keyStart: m.index, valueStart: m.index + m[0].length });
  }

  if (boundaries.length === 0) {
    if (paramNames.length === 1) {
      params[paramNames[0].toUpperCase()] = normalized;
      return params;
    }
    const parts = tokenizeArgs(normalized);
    let i = 0;
    for (const part of parts) {
      if (i < paramNames.length) {
        params[paramNames[i].toUpperCase()] = part;
        i += 1;
      }
    }
    return params;
  }

  const beforeFirst = normalized.substring(0, boundaries[0].keyStart).trim();
  if (beforeFirst) {
    const parts = tokenizeArgs(beforeFirst);
    let i = 0;
    for (const part of parts) {
      if (i < paramNames.length) {
        params[paramNames[i].toUpperCase()] = part;
        i += 1;
      }
    }
  }
  for (let i = 0; i < boundaries.length; i += 1) {
    const valueEnd = i + 1 < boundaries.length ? boundaries[i + 1].keyStart : normalized.length;
    let value = normalized.substring(boundaries[i].valueStart, valueEnd).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    params[boundaries[i].key] = value;
  }
  return params;
}

function extractGitHubPrParams(input) {
  const normalized = normalizeSlackLinks(input);
  const params = {};
  const direct = normalized.match(/(https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+))/i);
  if (direct) {
    params.URL = direct[1].replace(/^http:/i, "https:");
    params.REPO = direct[2];
    params.PR = direct[3];
    return params;
  }
  const repoPr = normalized.match(/(?:^|\s)([a-z0-9_.-]+\/[a-z0-9_.-]+)#(\d+)(?=\s|$)/i);
  if (repoPr) {
    params.REPO = repoPr[1];
    params.PR = repoPr[2];
    params.URL = `https://github.com/${params.REPO}/pull/${params.PR}`;
  }
  return params;
}

function coercePrReviewParams(argsStr, initial = {}) {
  const params = { ...initial };
  const normalized = normalizeSlackLinks(argsStr);
  const extracted = extractGitHubPrParams(normalized);
  if (extracted.URL && !params.URL) params.URL = extracted.URL;
  if (extracted.REPO && !params.REPO) params.REPO = extracted.REPO;
  if (extracted.PR && !params.PR) params.PR = extracted.PR;
  if (typeof params.URL === "string") {
    const fromUrl = extractGitHubPrParams(params.URL);
    if (fromUrl.URL) params.URL = fromUrl.URL;
    if (fromUrl.REPO) params.REPO = fromUrl.REPO;
    if (fromUrl.PR) params.PR = fromUrl.PR;
  }
  // Mangled commands (e.g. `...URL` backtick then a bare link, no "=") can
  // positionally assign a non-URL token to URL while the real PR link sits
  // elsewhere in argsStr — prefer the extracted link over debris.
  if (extracted.URL && !/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/i.test(String(params.URL || ""))) {
    params.URL = extracted.URL;
    params.REPO = extracted.REPO;
    params.PR = extracted.PR;
  }
  if (!params.URL && params.REPO && params.PR) {
    params.URL = `https://github.com/${params.REPO}/pull/${params.PR}`;
  }
  return params;
}

export function coerceSkillParams(skillName, argsStr, paramNames = []) {
  const normalized = normalizeSlackLinks(argsStr);
  const params = parseSkillParams(normalized, paramNames);
  if (String(skillName).toLowerCase() === "pr-review") {
    return coercePrReviewParams(normalized, params);
  }
  return params;
}

function listSkills(skills, acl, { showAll = false } = {}) {
  if (!skills.length) return "No skills available.";
  const lines = [];
  for (const skill of skills) {
    const allowed = isSkillAllowed(skill.name, acl);
    if (!allowed && !showAll) continue;
    const lock = !allowed ? " 🔒" : "";
    const params = skill.params?.length ? ` (${skill.params.join(", ")})` : "";
    const desc = skill.description ? ` — ${skill.description}` : "";
    lines.push(`- \`${skill.name}\`${params}${lock}${desc}`);
  }
  if (!lines.length) return showAll ? "No skills available." : "No skills available to you. Try `!skill list all`.";
  return lines.join("\n");
}

function helpText() {
  return [
    "Usage:",
    "- `!skill list` — skills you can run",
    "- `!skill list all` — all skills (locked ones marked 🔒)",
    "- `!skill run <name> [POSITIONAL] [KEY=value ...] [REFRESH=1]`",
    "- `!skill stop` — stop your running skill",
    "- `!skill help`",
  ].join("\n");
}

/**
 * Returns a turn-handler-shaped result, or null if not a recognized bang.
 *   { text, model, tier, reason, method, toolsUsed, adminFooter }
 */
export async function handleBang({ deployment, context, acl, text, client, history = [] }) {
  const cleaned = stripCodeMarkup(text);
  if (!isBangCommand(cleaned)) return null;

  const sub = cleaned.replace(/^!(skills?|workflows?)\s*/i, "").trim();
  const skillsDir = deployment?.skills?.dir;
  const skills = await discoverSkills(skillsDir);

  const reply = (responseText) => ({
    text: responseText,
    model: "skill-bang",
    tier: null,
    reason: "bang-command",
    method: "deterministic",
    toolsUsed: [],
    adminFooter: "",
  });

  if (!sub || sub === "help") return reply(helpText());

  if (sub === "list") return reply(listSkills(skills, acl));
  const listAll = sub.match(/^list\s+all$/i);
  if (listAll) return reply(listSkills(skills, acl, { showAll: true }));

  if (sub === "stop") {
    const userId = context.userId || context.user?.id;
    const all = context.permissionLevel === "admin" && /\bstop\s+all\b/i.test(cleaned);
    const result = await stopRunner({ userId, all });
    if (result.stopped === 0) return reply("No skill running for you.");
    return reply(`Stopped: ${result.names.map((n) => `\`${n}\``).join(", ")}.`);
  }
  if (sub === "stop all") {
    if (context.permissionLevel !== "admin") return reply("Only admins can stop all skills.");
    const result = await stopRunner({ all: true });
    return reply(`Stopped ${result.stopped} skill(s): ${result.names.map((n) => `\`${n}\``).join(", ") || "none"}.`);
  }

  // Accept "!skill <name> ..." without the run verb when <name> is a known
  // skill — users drop "run" often enough that failing to help is worse.
  let runMatch = sub.match(/^run\s+(\S+)(.*)?$/i);
  if (!runMatch) {
    const bare = sub.match(/^(\S+)(.*)?$/);
    const bareName = bare?.[1]?.toLowerCase().replace(/[`'"]/g, "");
    if (bareName && skills.some((s) => s.name === bareName)) {
      runMatch = bare;
    }
  }
  if (runMatch) {
    const skillName = runMatch[1].toLowerCase().replace(/[`'"]/g, "");
    const argsStr = (runMatch[2] || "").trim();
    const skill = skills.find((s) => s.name === skillName) || await loadSkill(skillsDir, skillName);
    if (!skill) return reply(`Skill \`${skillName}\` not found. Use \`!skill list\` to see available skills.`);

    const userId = context.userId || context.user?.id;
    const userName = context.userName;
    const channelId = context.channelId;
    const threadTs = context.threadId || context.threadTs;

    const acl_check = canRunSkill({ acl, deployment, skillName, userId });
    if (!acl_check.ok) return reply(acl_check.message);

    const params = coerceSkillParams(skillName, argsStr, skill.params || []);

    const handle = await startRunner({
      deployment, userId, userName, skillName,
      timeZone: context.timeZone,
      workspace: context.workspace,
      params, channelId, threadTs, client,
      frontmatter: skill.frontmatter,
      body: skill.body,
      skillFile: skill.filename,
      threadContext: history,
      platform: context.platform,
    });
    if (handle?.cached) {
      return reply(`Serving cached \`${skillName}\` from today. Run with \`REFRESH=1\` for a fresh result.`);
    }
    return reply(`Running \`${skillName}\`... results will appear below when done.`);
  }

  return reply(`Unknown sub-command. ${helpText()}`);
}
