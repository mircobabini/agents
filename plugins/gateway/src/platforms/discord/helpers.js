import { storeMessage } from "../../history/store.js";
import { downscaleImage } from "../../runtime/image-utils.js";
import { sanitizeCode } from "../../runtime/code-sanitize.js";
import {
  isThreadTextFile,
  loadThreadTextFile,
  threadFileDownloadLimit,
  threadDocumentKind,
  attachThreadTextFiles as attachSharedThreadTextFiles,
} from "../../runtime/thread-attachments.js";

const MAX_THREAD_IMAGES = 6;
const THREAD_IMAGE_CACHE_MAX = 100;
const threadImageCache = new Map();
const THREAD_TEXT_CACHE_MAX = 100;
const threadTextCache = new Map();

function cacheThreadImage(key, value) {
  if (threadImageCache.size >= THREAD_IMAGE_CACHE_MAX) {
    threadImageCache.delete(threadImageCache.keys().next().value);
  }
  threadImageCache.set(key, value);
}

// Discord CDN URLs are public but expire; download immediately, no auth.
async function downloadDiscordFile(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function mentionLookup(lookup, id) {
  return typeof lookup?.get === "function" ? lookup.get(id) : lookup?.[id];
}

// Close only the horizontal whitespace gap around a removed mention.
function removeBotMentions(text, pattern) {
  const re = new RegExp(`[ \t]*(?:${pattern})([:,])?[ \t]*`, "g");
  return text.replace(re, (match, punct, offset, source) => {
    const before = offset === 0 ? "\n" : source[offset - 1];
    const after = source[offset + match.length] ?? "\n";
    if (before === "\n") return "";
    if (after === "\n") return punct || "";
    return `${punct || ""}${/[ \t]/.test(match) ? " " : ""}`;
  });
}

export function normalizeDiscordText(text = "", { botUserId = "", botName = "", botRoleIds, users, roles, channels } = {}) {
  let out = String(text);
  if (/^\d+$/.test(botUserId)) {
    const patterns = [`<@!?${botUserId}>`];
    for (const id of botRoleIds || []) {
      if (/^\d+$/.test(id)) patterns.push(`<@&${id}>`);
    }
    const selfPattern = patterns.join("|");
    if (botName) {
      const tagsOthers = [...out.matchAll(/<@!?(\d+)>|<@&(\d+)>/g)].some((match) =>
        match[1] ? match[1] !== botUserId : !botRoleIds?.has?.(match[2]),
      );
      if (!tagsOthers) {
        out = out.replace(new RegExp(`^\\s*(?:${selfPattern})(?:[:,](?=\\s|$))?[^\\S\\n]*`), "");
      }
      out = out.replace(new RegExp(selfPattern, "g"), () => `@${botName}`);
    } else {
      out = removeBotMentions(out, selfPattern);
    }
  }
  out = out.replace(/<@!?(\d+)>/g, (_match, id) => {
    const name = mentionLookup(users, id);
    return name && name !== id ? `@${name} (${id})` : `@${id}`;
  });
  out = out.replace(/<@&(\d+)>/g, (_match, id) => `@${mentionLookup(roles, id) || `role:${id}`}`);
  out = out.replace(/<#(\d+)>/g, (_match, id) => `#${mentionLookup(channels, id) || id}`);
  return out.replace(/<a?:([^:>]+):\d+>/g, (_match, name) => `:${name}:`).trim();
}

function mentionEntries(collection, ids) {
  if (typeof collection?.entries === "function") return collection.entries();
  if (typeof collection?.values === "function") {
    return [...collection.values()].map((value) => [value?.id || value?.user?.id, value]);
  }
  if (typeof collection?.get === "function") return ids.map((id) => [id, collection.get(id)]);
  return Object.entries(collection || {});
}

export function resolveDiscordMentions(message, { botUserId = "" } = {}) {
  const users = new Map();
  const roles = new Map();
  const botRoleIds = new Set();
  const channels = new Map();
  const ids = [...extractMessageText(message || {}).matchAll(/<(?:@!?|@&|#)(\d+)>/g)].map((match) => match[1]);
  for (const [id, user] of mentionEntries(message?.mentions?.users, ids)) {
    const name = user?.globalName || user?.displayName || user?.username;
    if (id && id !== botUserId && name) users.set(id, name);
  }
  // Guild display names take precedence over global user names.
  for (const [id, member] of mentionEntries(message?.mentions?.members, ids)) {
    const name = member?.displayName || member?.nickname;
    if (id && id !== botUserId && name) users.set(id, name);
  }
  for (const [id, role] of mentionEntries(message?.mentions?.roles, ids)) {
    if (id && role?.name) roles.set(id, role.name);
    if (id && botUserId && role?.tags?.botId === botUserId) botRoleIds.add(id);
  }
  for (const [id, channel] of mentionEntries(message?.mentions?.channels, ids)) {
    if (id && channel?.name) channels.set(id, channel.name);
  }
  return { users, roles, channels, botRoleIds };
}

export function normalizeDiscordMessageText(message, { botUserId = "", botName = "" } = {}) {
  return normalizeDiscordText(extractMessageText(message || {}), { botUserId, botName, ...resolveDiscordMentions(message, { botUserId }) });
}

/**
 * Shape model output for Discord. Discord renders most CommonMark (**bold**,
 * *italic*, `code`, fenced blocks, > quotes, # headings, lists) natively, so
 * unlike Slack this is mostly passthrough. These fixes:
 *   1. Masked links [label](url) are preserved — Discord renders them as
 *      hyperlinks in bot messages, so the model's link structure survives.
 *   2. Sanitize fenced and inline code (strip smart quotes / NBSP / zero-width)
 *      so pasted PHP/JS/Python doesn't silently fail to parse on copy.
 *   3. Normalize list indentation to 2-space steps per contiguous list block.
 *      Models commonly emit 4-space sub-bullets; Discord treats indent jumps
 *      larger than one step as ever-deeper nesting, so identical 4-space
 *      siblings render as a staircase.
 */
const LIST_LINE = /^( +)((?:[-*+] |\d+\. ).*)$/;

function renormalizeBlock(lines) {
  const indents = lines.map((l) => l.match(LIST_LINE)).filter(Boolean).map((m) => m[1].length);
  if (!indents.length) return lines;
  const unit = indents.every((n) => n % 4 === 0) ? 4 : indents.every((n) => n % 3 === 0) ? 3 : 2;
  return lines.map((line) => {
    const m = line.match(LIST_LINE);
    if (!m) return line;
    const level = Math.max(1, Math.round(m[1].length / unit));
    return "  ".repeat(level) + m[2];
  });
}

// Scope indent detection to contiguous list blocks (separated by blank or
// non-list lines) so two unrelated lists with different indent units don't
// pollute each other's unit detection.
function normalizeListIndent(part) {
  const lines = part.split("\n");
  const out = [];
  let block = [];
  const isListLike = (l) => LIST_LINE.test(l) || /^(?:[-*+] |\d+\. )/.test(l);
  for (const line of lines) {
    if (isListLike(line)) {
      block.push(line);
    } else {
      if (block.length) { out.push(...renormalizeBlock(block)); block = []; }
      out.push(line);
    }
  }
  if (block.length) out.push(...renormalizeBlock(block));
  return out.join("\n");
}
export function discordifyMarkdown(text) {
  if (text == null) return text;
  const FENCE = /(```[\s\S]*?```)/g;
  return String(text).split(FENCE).map((part, i) => {
    if (i % 2 === 1) {
      const body = part.slice(3, -3);
      const nl = body.indexOf("\n");
      const lang = nl > -1 ? body.slice(0, nl) : "";
      const code = nl > -1 ? body.slice(nl + 1) : body;
      // Only treat the first line as a lang tag if it's a bare token.
      if (/^[a-z0-9+#-]*$/i.test(lang.trim())) {
        return `\`\`\`${lang}\n${sanitizeCode(code)}\`\`\``;
      }
      return `\`\`\`${sanitizeCode(body)}\`\`\``;
    }
    const clean = part.replace(/(?<!`)(`{1,2})(?!`)([^\n]*?[^`\n])\1(?!`)/g, (_match, ticks, code) => (
      `${ticks}${sanitizeCode(code)}${ticks}`
    ));
    return normalizeListIndent(clean);
  }).join("");
}

export function extractUploads(output) {
  const uploadPaths = [];
  const cleanOutput = String(output || "")
    .replace(/\[UPLOAD:(\/[^\]]+)\]/g, (_, filePath) => {
      uploadPaths.push(filePath.trim());
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanOutput, uploadPaths };
}

/**
 * Merge an other-bot message's embeds into a plain-text body. Some peer bots
 * answer via embeds, so without this the history entry would be empty.
 */
export function extractMessageText(message) {
  const parts = [];
  if (message.content) parts.push(message.content);
  for (const embed of message.embeds || []) {
    if (embed.title) parts.push(embed.title);
    if (embed.description) parts.push(embed.description);
    for (const field of embed.fields || []) {
      parts.push(`${field.name}: ${field.value}`);
    }
  }
  return parts.join("\n").trim();
}

// True when a message pings the bot: user mention, reply-ping, bot-role mention, or literal <@id> text.
export function isBotMentioned(message, botUserId) {
  if (!botUserId || !message) return false;
  if (message.mentions?.users?.has?.(botUserId)) return true;
  if (message.mentions?.roles?.some?.((role) => role.tags?.botId === botUserId)) return true;
  const text = extractMessageText(message);
  return text.includes(`<@${botUserId}>`) || text.includes(`<@!${botUserId}>`);
}

// Discord message time as an SQLite DATETIME string, or null when unknown.
export function discordMessageTimestamp(message) {
  const ms = message?.createdTimestamp ?? message?.createdAt?.getTime?.();
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) : null;
}

/**
 * Fetch recent thread/channel history as runtime-shaped entries. `channel` is
 * a discord.js channel (thread or text channel). Newest-last (chronological).
 */
export async function fetchThreadHistory(channel, botUserId, { limit = 30, beforeId = null } = {}) {
  if (!channel?.messages?.fetch) return [];
  try {
    const fetched = await channel.messages.fetch({ limit: Math.min(limit + 1, 50), ...(beforeId ? { before: beforeId } : {}) });
    const ordered = [...fetched.values()].sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)));
    return ordered
      .filter((msg) => beforeId ? msg.id !== beforeId : true)
      .map((msg) => {
        const isBot = msg.author?.id === botUserId;
        const attachments = [...(msg.attachments?.values?.() || [])];
        const imageSources = attachments
          .filter((att) => (att.contentType || "").toLowerCase().startsWith("image/") && !(att.contentType || "").includes("svg"))
          .filter((att) => att.url);
        const imageFiles = imageSources.map((att) => ({
          id: att.id,
          name: att.name || "image",
          mimetype: (att.contentType || "").toLowerCase(),
          url: att.url,
          size: att.size || 0,
        }));
        // Audio posted earlier in the thread: surface name + url so the model
        // can transcribe it on request via transcribe_audio. Discord CDN urls
        // are public (no auth). Model-initiated, not auto-transcribed.
        const audioSources = attachments
          .filter((att) => {
            const m = (att.contentType || "").toLowerCase();
            const ext = (att.name || "").split(".").pop()?.toLowerCase();
            return m.startsWith("audio/") || ["mp3", "wav", "m4a", "ogg", "flac", "aac", "opus"].includes(ext);
          })
          .filter((att) => att.url);
        const audioFiles = audioSources.map((att) => ({
          id: att.id,
          name: att.name || "audio",
          mimetype: (att.contentType || "").toLowerCase(),
          url: att.url,
          size: att.size || 0,
        }));
        const otherSources = attachments.filter((att) => !imageSources.includes(att) && !audioSources.includes(att));
        const textFiles = otherSources
          .filter((att) => att.url && (isThreadTextFile({
            name: att.name,
            mimetype: att.contentType,
            filetype: (att.name || "").split(".").pop(),
          }) || threadDocumentKind({ name: att.name, mimetype: att.contentType })))
          .map((att) => ({
            id: att.id,
            name: att.name || "unnamed",
            mimetype: (att.contentType || "").toLowerCase(),
            url: att.url,
            size: att.size || 0,
          }));
        const otherFiles = otherSources
          .map((att) => `${att.name || "unnamed"} (${att.contentType || "unknown type"}${att.id ? `, ${att.id}` : ""})`);
        let content = normalizeDiscordMessageText(msg, { botUserId });
        if (audioFiles.length) {
          const notes = audioFiles
            .map((f) => `[audio attachment: ${f.name} — transcribe on request with transcribe_audio using url: ${f.url}]`)
            .join("\n");
          content = content ? `${content}\n${notes}` : notes;
        }
        if (otherFiles.length) {
          content = [content, `[Files attached to this message: ${otherFiles.join("; ")}]`].filter(Boolean).join("\n\n");
        }
        const createdAt = discordMessageTimestamp(msg);
        return {
          role: isBot ? "assistant" : "user",
          content,
          user_id: msg.author?.id || "unknown",
          user_name: isBot ? "Assistant" : (msg.member?.displayName || msg.author?.username || msg.author?.id || "Unknown"),
          ts: msg.id,
          ...(createdAt ? { createdAt, timestamp: createdAt } : {}),
          // A thread started from a message shares that message's id.
          ...(channel.isThread?.() ? { thread_starter: msg.id === channel.id } : {}),
          imageFiles,
          audioFiles,
          ...(textFiles.length ? { textFiles } : {}),
        };
      })
      .filter((msg) => msg.content || msg.imageFiles.length || msg.audioFiles.length);
  } catch {
    return [];
  }
}

export async function attachThreadTextFiles(history, { maxFileBytes, maxTotalBytes, maxFiles, fetchImpl = fetch } = {}) {
  return attachSharedThreadTextFiles(history, {
    loadFile: async (file, options) => {
      if (file.size > threadFileDownloadLimit(file)) return { skipped: "too large to inline" };
      const key = file.id;
      const cached = key ? threadTextCache.get(key) : null;
      if (cached?.maxFileBytes === options.maxFileBytes) {
        threadTextCache.delete(key);
        threadTextCache.set(key, cached);
        return cached.result;
      }
      const result = await loadThreadTextFile(file, { ...options, fetchImpl });
      // Cache successful reads and permanent skips; download failures retry next turn.
      if (key && (result.text !== undefined || result.permanent)) {
        threadTextCache.delete(key);
        if (threadTextCache.size >= THREAD_TEXT_CACHE_MAX) threadTextCache.delete(threadTextCache.keys().next().value);
        threadTextCache.set(key, { maxFileBytes: options.maxFileBytes, result });
      }
      return result;
    },
    maxFileBytes,
    maxTotalBytes,
    maxFiles,
  });
}

/**
 * Download + downscale images referenced by thread history (newest-first,
 * capped) and attach as buffers so the turn handler can re-send them.
 */
export async function attachThreadImages(history, { downscaleFactor = null, maxImages = MAX_THREAD_IMAGES } = {}) {
  if (!history?.length) return history;
  const refs = [];
  for (let i = history.length - 1; i >= 0 && refs.length < maxImages; i--) {
    for (const file of (history[i].imageFiles || [])) {
      if (refs.length >= maxImages) break;
      refs.push({ entryIndex: i, file });
    }
  }
  await Promise.all(refs.map(async ({ entryIndex, file }) => {
    const key = `${file.id}:${downscaleFactor}`;
    try {
      let img = threadImageCache.get(key);
      if (!img) {
        const raw = await downloadDiscordFile(file.url);
        img = await downscaleImage(raw, file.mimetype, downscaleFactor);
        cacheThreadImage(key, img);
      }
      const entry = history[entryIndex];
      (entry.images ||= []).push({ name: file.name, mediaType: img.mediaType, buffer: img.buffer });
    } catch {
      // Skip images that fail to download/decode; the rest still attach.
    }
  }));
  return history;
}

export function storeDiscordHistoryMessages({ deployment, workspace, channelId, channelName = channelId, history, threadId, channelType, sessionId }) {
  for (const msg of history || []) {
    if (!msg.ts || !msg.content) continue;
    storeMessage({
      dbPath: deployment.history?.db_path,
      sessionId,
      platform: "discord",
      workspace,
      channelId,
      channelName,
      threadId,
      userId: msg.user_id || "unknown",
      userName: msg.user_name,
      role: msg.role,
      content: msg.content,
      metadata: { fetchedForContext: true },
      platformMessageId: msg.ts,
      timestamp: msg.createdAt,
      channelType,
    });
  }
}

export async function addEyesReaction(message, botUserId) {
  if (typeof message?.react !== "function") return async () => {};
  let reaction = null;
  try {
    reaction = await message.react("👀");
  } catch {
    return async () => {};
  }
  let cleared = false;
  return async () => {
    if (cleared) return;
    cleared = true;
    try {
      const target = reaction?.users?.remove
        ? reaction
        : (message.reactions?.cache?.get?.("👀")
          || message.reactions?.cache?.find?.((r) => r.emoji?.name === "👀"));
      if (!target?.users?.remove) return;
      if (botUserId) await target.users.remove(botUserId);
      else await target.users.remove();
    } catch {}
  };
}
