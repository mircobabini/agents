import { escapeHtml } from "../ember/markdown.js";

const ZWSP = "\u200B";

/** Break every @-mention form (<@id>, @here, @channel, @name) with a zero-width space so nothing pings. */
export function neutralizeMentions(text) {
  return String(text ?? "").replace(/@(?=[\p{L}\p{N}_])/gu, `@${ZWSP}`);
}

/** Visitor-supplied text as inert Ember HTML: escaped, mentions broken, no Markdown or links rendered. */
export function visitorTextToEmberHtml(text, { label = "" } = {}) {
  const body = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  const paragraphs = body.split(/\n{2,}/).map((p) => escapeHtml(neutralizeMentions(p)).replace(/\n/g, "<br>"));
  if (label && paragraphs.length) paragraphs[0] = `<strong>${escapeHtml(label)}</strong> ${paragraphs[0]}`;
  return paragraphs.map((p) => `<p>${p}</p>`).join("") || "<p></p>";
}

/** One-line, inert version of a visitor field for the thread parent. */
function field(value, max = 200) {
  return neutralizeMentions(String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max));
}

/** A page URL without its #fragment, for comparing pages. */
export function normalizePageUrl(url) {
  return url ? String(url).split("#")[0] : null;
}

function link(url, text) {
  return url ? `<a href="${escapeHtml(url)}">${escapeHtml(text)}</a>` : escapeHtml(text);
}

/** The URL's origin, or null. */
export function urlOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Whether a visitor-reported URL is on one of the site's configured origins. */
function linkable(url, origins) {
  return Boolean(url && origins?.has(urlOrigin(url)));
}

/**
 * `"Title"` (or the URL when there is no title), linked only when the page is on one of the site's
 * origins; otherwise plain text with the URL. Visitor text, so neutralized.
 */
function pageLink(url, title, origins) {
  if (!url) return escapeHtml(title ? `"${field(title, 200)}"` : "unknown page");
  if (linkable(url, origins)) return link(url, title ? `"${field(title, 200)}"` : field(url, 500));
  return escapeHtml(title ? `"${field(title, 200)}" (${field(url, 500)})` : field(url, 500));
}

/** "Usage today: 1/30 messages · 1/5 chats · 1/60 in this chat". */
export function formatUsage(usage) {
  if (!usage) return "";
  const parts = [`${usage.messages.used}/${usage.messages.limit} messages`];
  if (usage.chats) parts.push(`${usage.chats.used}/${usage.chats.limit} chats`);
  parts.push(`${usage.chat.used}/${usage.chat.limit} in this chat`);
  return `Usage today: ${parts.join(" · ")}`;
}

/**
 * The Ember parent post for a new chat. Logged in: full name · email · levels · edit link (from the
 * staff-only details when the site sent them). Logged out: the IP. Then the starting page and usage.
 * Every visitor-supplied value is escaped with mentions broken.
 */
export function buildChatParentHtml({ visitor, staff = null, searchQuery = null, usage = null, origins = null }) {
  const head = ["New site chat"];
  if (searchQuery) head.push(`from search: "${field(searchQuery, 300)}"`);
  const lines = [`<strong>${head.map(escapeHtml).join(" · ")}</strong>`];
  if (visitor.user) {
    const levels = staff?.levels?.length ? staff.levels : (visitor.user.levels || []);
    const who = [
      `<strong>${escapeHtml(field(staff?.name || visitor.user.name, 120) || "Member")}</strong>`,
      // The email comes from the site's authenticated session, so it is shown as-is.
      staff?.email ? `<a href="mailto:${escapeHtml(staff.email)}">${escapeHtml(staff.email)}</a>` : null,
      escapeHtml(levels.length ? levels.map((l) => field(l, 80)).join(", ") : "No membership"),
      staff?.editUrl ? link(staff.editUrl, "View/edit member") : null,
    ].filter(Boolean);
    lines.push(who.join(" · "));
  } else {
    lines.push(`Visitor · ${escapeHtml(field(visitor.ip, 64))}`);
  }
  const started = visitor.startPageUrl !== undefined ? [visitor.startPageUrl, visitor.startPageTitle] : [visitor.pageUrl, visitor.pageTitle];
  lines.push(`Started on: ${pageLink(...started, origins)}`);
  const usageLine = formatUsage(usage);
  if (usageLine) lines.push(escapeHtml(usageLine));
  return `<p>${lines.join("<br>")}</p>`;
}

/** Thread note when the visitor moves to another page. */
export function buildPageChangeHtml({ url, title = null, origins = null }) {
  const target = linkable(url, origins) ? link(url, field(url, 500)) : escapeHtml(field(url, 500));
  return `<p><em>Now viewing ${title ? `${escapeHtml(`"${field(title, 200)}"`)}: ` : ""}${target}</em></p>`;
}

/**
 * Route a staff message in a chat thread: "note" (starts with //, or @mentions a person),
 * "command" (@mentions the assistant), or "relay" (anything else goes to the visitor).
 */
export function classifyStaffMessage({ plain, mentions = [], botId = null, botIds = [], assistantName = "" }) {
  const text = String(plain || "").trim();
  if (text.startsWith("//")) return "note";
  if (botId && mentions.includes(String(botId))) return "command";
  if (assistantName) {
    const name = assistantName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`^@${name}\\b`, "i").test(text)) return "command";
  }
  const bots = new Set([botId, ...botIds].filter(Boolean).map(String));
  if (mentions.some((id) => !bots.has(String(id)))) return "note";
  return "relay";
}

/** Strip the leading @assistant mention from a staff command. */
export function stripAssistantMention(plain, assistantName = "") {
  const text = String(plain || "").trim();
  if (!assistantName) return text;
  const name = assistantName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`^@${name}\\b[\\s,:]*`, "i"), "").trim() || text;
}
