const FETCH_TIMEOUT_MS = 15_000;

// Ember stores a mention as <action-text-attachment content-type="application/vnd.campfire.mention" sgid="<user id>">.
const MENTION_ATTACHMENT = /<action-text-attachment\b[^>]*content-type="application\/vnd\.campfire\.mention"[^>]*>/gi;
const SGID = /\bsgid="([^"]+)"/i;

/** The ids of the people a message's HTML mentions. */
export function mentionedIds(html) {
  const ids = [];
  for (const tag of String(html || "").match(MENTION_ATTACHMENT) || []) {
    const id = SGID.exec(tag)?.[1];
    if (id) ids.push(id);
  }
  return ids;
}

/** The bot user id inside a bot key (`<bot id>-<token>`), or null. */
export function botIdFromKey(key) {
  const [botId, token] = String(key || "").split("-");
  return botId && token ? botId : null;
}

/** The bot key inside a room's messages path (/rooms/<room>/<key>/messages), or null. */
export function keyFromMessagesPath(messagesPath) {
  const match = /^\/rooms\/[^/]+\/([^/]+)\/messages$/.exec(String(messagesPath || ""));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** read(key) through the client's key fallback (readWithKeys) when it has one, else with its bot key. */
export function readWithClientKeys(client, roomId, read) {
  return typeof client.readWithKeys === "function" ? client.readWithKeys(roomId, read) : read(client.botKey);
}

// What older Ember servers (no `joined` flag) send for a join line.
const LEGACY_JOIN_HTML = /^(?:<p>\s*joined the room\s*<\/p>|<div class="lexxy-content">\s*<p>\s*joined the room\s*<\/p>\s*<\/div>)$/;

/** "channel_join" / "huddle" for Ember's own join lines and huddle cards, else undefined. */
function systemSubtype(message, { plain, html, ids, creator, rawAttachment }) {
  if (message?.joined === true) return "channel_join";
  if (message?.huddle && typeof message.huddle === "object") return "huddle";
  // Legacy servers: only the exact join text from a non-bot, with nothing else attached, counts.
  if (plain === "joined the room" && !rawAttachment && ids.length === 0 && creator.role !== "bot"
    && (!html || LEGACY_JOIN_HTML.test(html))) return "channel_join";
  return undefined;
}

/** True for a message toThreadMessage marked as an Ember system message (join line, huddle card). */
export function isSystemMessage(message) {
  return message?.subtype === "channel_join" || message?.subtype === "huddle";
}

/**
 * One message from Ember's bot API, in the shape the Slack thread decision
 * code reads: ts in ms, user, bot_id for any bot, and text whose mentions
 * read <@id> so an explicit mention is recognised.
 */
export function toThreadMessage(message) {
  const creator = message?.creator || {};
  const ids = mentionedIds(message?.body?.html);
  const plain = String(message?.body?.plain_text || "").trim();
  const html = String(message?.body?.html || "").trim();
  const rawAttachment = message?.attachment && typeof message.attachment === "object" ? message.attachment : null;
  const ts = Date.parse(message?.created_at || "");
  return {
    id: String(message?.id || ""),
    ts: Number.isFinite(ts) ? ts : null,
    user: String(creator.id || ""),
    userName: String(creator.name || "").trim() || "Ember user",
    bot_id: creator.role === "bot" ? String(creator.id || "") : undefined,
    text: ids.length ? `${plain}\n${ids.map((id) => `<@${id}>`).join(" ")}` : plain,
    plain,
    mentions: ids,
    rawAttachment,
    subtype: systemSubtype(message, { plain, html, ids, creator, rawAttachment }),
  };
}

/**
 * A thread through the bot API: its parent message first, then its newest
 * replies, oldest first. Returns null when Ember has no such thread (404).
 * The URL holds the bot key, so it never appears in errors.
 */
export async function fetchEmberThread({ origin, roomId, key, parentId, fetchImpl = fetch }) {
  const url = `${origin}/rooms/${encodeURIComponent(roomId)}/${encodeURIComponent(key)}/messages?thread=${encodeURIComponent(parentId)}`;
  let res;
  try {
    res = await fetchImpl(url, { headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`ember thread read failed: ${err?.name || "Error"}`);
  }
  if (res.status === 404) {
    await res.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`ember thread read failed: HTTP ${res.status}`);
  }
  const body = await res.json();
  return Array.isArray(body) ? body.map(toThreadMessage).filter((m) => m.id) : [];
}
