import { mentionedIds } from "./thread.js";

// A room's bot address as Ember sends it: /rooms/<room id>/<bot key>/messages, optionally ?thread=<parent id>.
const ROOM_PATH = /^\/rooms\/([^/?#.]+)\/([^/?#.]+)\/messages(?:\?thread=([^&#]+))?$/;
const MENTION_ATTACHMENT = /<action-text-attachment\b[^>]*content-type="application\/vnd\.campfire\.mention"[^>]*>/gi;
const SGID = /\bsgid="([^"]+)"/i;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function str(value) {
  return typeof value === "string" ? value : (typeof value === "number" ? String(value) : "");
}

/** The room id, thread parent id (or null) and base messages path of a delivery's room.path, or null if malformed. */
export function parseRoomPath(roomPath) {
  const match = ROOM_PATH.exec(String(roomPath || ""));
  if (!match) return null;
  const roomId = decode(match[1]);
  const threadParentId = match[3] === undefined ? null : decode(match[3]);
  if (!roomId || (match[3] !== undefined && !threadParentId)) return null;
  return {
    roomId,
    threadParentId,
    messagesPath: `/rooms/${match[1]}/${match[2]}/messages`,
  };
}

// Permalink of a thread reply: /rooms/<room>/threads/<parent>/@<id>.
const THREAD_PERMALINK = /^\/rooms\/[^/]+\/threads\/([^/]+)\/@[^/]+$/;

/** The thread parent id a message permalink names, or null for a top-level message. */
export function threadFromMessagePath(messagePath) {
  const match = THREAD_PERMALINK.exec(String(messagePath || ""));
  return match ? decode(match[1]) : null;
}

/** The message id at the end of a permalink (Location header of a bot post), or null. */
export function messageIdFromLocation(location) {
  const match = /\/@([^/?#]+)$/.exec(String(location || ""));
  return match ? decode(match[1]) : null;
}

/**
 * Validate and flatten one Ember webhook delivery. Returns null when a field
 * needed to answer is missing. Ember sends room.name null for a direct room.
 */
export function parseEmberPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const { user, room, message } = payload;
  const userId = str(user?.id);
  const messageId = str(message?.id);
  const roomPath = parseRoomPath(room?.path);
  if (!userId || !messageId || !roomPath) return null;
  if (str(room?.id) && str(room.id) !== roomPath.roomId) return null;
  const roomName = str(room?.name).trim();
  const plain = str(message?.body?.plain).trim();
  const html = message?.body?.html;
  // A file message has no html; its plain text is the file name.
  const text = html === null && plain ? `(shared a file: ${plain})` : plain;
  const threadParentId = roomPath.threadParentId || threadFromMessagePath(message?.path);
  return {
    userId,
    userName: str(user?.name).trim() || "Ember user",
    // Forward-compatible: Ember webhooks omit user.role today; honored if added.
    senderIsBot: str(user?.role).trim().toLowerCase() === "bot",
    roomId: roomPath.roomId,
    roomName: roomName || null,
    isDM: !roomName,
    messageId,
    text,
    threadParentId,
    postPath: roomPath.messagesPath,
    // Ember's attachment (filename, content_type, byte_size, path), resolved against the origin by the client.
    plainBody: html !== null,
    rawHtml: typeof html === "string" ? html : null,
    mentions: typeof html === "string" ? mentionedIds(html) : [],
    rawAttachment: message?.attachment && typeof message.attachment === "object" ? message.attachment : null,
  };
}

/**
 * Normalizes unstripped Ember plain_text to match Slack: drops a lone opening
 * @<botName> when no other users are mentioned, preserving all other positions.
 */
export function normalizeEmberMentionText(plainText, { botId = "", botName = "", mentions = [] } = {}) {
  const out = String(plainText || "").trim();
  if (!out || !botName) return out;
  const tagsOthers = Boolean(botId && mentions.some((id) => id !== botId));
  if (tagsOthers) return out;
  const escaped = escapeRegExp(botName);
  return out.replace(new RegExp(`^@${escaped}(?:[:,](?=\\s|$))?[^\\S\\n]*`, "i"), "").trim();
}

/**
 * Fallback for webhook deliveries when syncThread has no plain_text: restores
 * an opening @<botName> stripped by Ember's webhook, or flags mid-message strips.
 */
export function restoreEmberMentionFromHtml({ plain, html, botId = "", botName = "" } = {}) {
  const text = String(plain || "").trim();
  if (!botId || !botName || !html) return { text, selfMentionStripped: false };
  const mentions = mentionedIds(html);
  if (!mentions.includes(botId)) return { text, selfMentionStripped: false };

  let botTagIndex = -1;
  for (const match of String(html).matchAll(MENTION_ATTACHMENT)) {
    if (SGID.exec(match[0])?.[1] === botId) {
      botTagIndex = match.index;
      break;
    }
  }
  const hasLeadingText = botTagIndex >= 0
    ? String(html).slice(0, botTagIndex).replace(/<[^>]*>/g, "").trim().length > 0
    : true;
  const tagsOthers = mentions.some((id) => id !== botId);

  if (!tagsOthers && !hasLeadingText) {
    return { text, selfMentionStripped: false };
  }
  if (!hasLeadingText && mentions[0] === botId) {
    return { text: `@${botName} ${text}`.trim(), selfMentionStripped: false };
  }
  return { text, selfMentionStripped: true };
}
