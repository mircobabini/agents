const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** Key for a logged-in visitor: users are per site. */
export function userLimitKey(site, userId) {
  return `${site}:${userId}`;
}

/** The scope keys a visitor is limited and blocked by. */
export function visitorKeys(site, visitor) {
  return { ip: visitor.ipKey, user: visitor.user ? userLimitKey(site, visitor.user.id) : null };
}

function retryAfter(store, oldest, windowMs) {
  return Math.max(1, Math.ceil(((oldest || store.now()) + windowMs - store.now()) / 1000));
}

/** The active block that applies to this visitor (user block, then IP block), or null. */
export function findBlock(store, { site, visitor }) {
  const keys = visitorKeys(site, visitor);
  return (keys.user && store.getBlock("user", keys.user)) || store.getBlock("ip", keys.ip) || null;
}

/** Effective per-scope message limits after overrides. */
export function effectiveLimits(store, { site, visitor, chatId, limits }) {
  const keys = visitorKeys(site, visitor);
  const ipOverride = store.getOverride("ip", keys.ip);
  const userOverride = keys.user ? store.getOverride("user", keys.user) : null;
  const chatOverride = chatId ? store.getOverride("chat", chatId) : null;
  return {
    ipMessagesPerDay: ipOverride?.messages_per_day ?? limits.ip_messages_per_day,
    ipChatsPerDay: limits.ip_chats_per_day,
    userMessagesPerDay: userOverride?.messages_per_day ?? limits.user_messages_per_day,
    chatMessages: chatOverride?.messages_per_day ?? limits.chat_messages,
    overrides: { ip: ipOverride, user: userOverride, chat: chatOverride },
  };
}

/**
 * Whether one more visitor message is allowed. Logged-out visitors are limited per IP (messages and
 * new chats per 24 h), logged-in visitors per user; every chat has a visitor-message cap.
 * Returns { ok: true } or { ok: false, retryAfter, reason }.
 */
export function checkMessageLimits(store, { site, visitor, chatId, isNewChat, limits }) {
  const keys = visitorKeys(site, visitor);
  const eff = effectiveLimits(store, { site, visitor, chatId, limits });
  if (keys.user) {
    const used = store.usage("message", `user:${keys.user}`, DAY_MS);
    if (used.count >= eff.userMessagesPerDay) return { ok: false, reason: "user_messages", retryAfter: retryAfter(store, used.oldest, DAY_MS) };
  } else {
    const used = store.usage("message", `ip:${keys.ip}`, DAY_MS);
    if (used.count >= eff.ipMessagesPerDay) return { ok: false, reason: "ip_messages", retryAfter: retryAfter(store, used.oldest, DAY_MS) };
    if (isNewChat) {
      const chats = store.usage("chat", `ip:${keys.ip}`, DAY_MS);
      if (chats.count >= eff.ipChatsPerDay) return { ok: false, reason: "ip_chats", retryAfter: retryAfter(store, chats.oldest, DAY_MS) };
    }
  }
  if (!isNewChat && store.countChatVisitorMessages(chatId) >= eff.chatMessages) {
    // A full chat doesn't free up with time; the visitor can start a new one.
    return { ok: false, reason: "chat_messages", retryAfter: 3600 };
  }
  return { ok: true };
}

/** Count an accepted visitor message (and the new chat, when it is one). */
export function recordMessageUsage(store, { site, visitor, isNewChat }) {
  const keys = visitorKeys(site, visitor);
  store.recordUsage("message", keys.user ? `user:${keys.user}` : `ip:${keys.ip}`);
  if (isNewChat) store.recordUsage("chat", `ip:${keys.ip}`);
}

/** Whether the deployment-wide assistant turn cap for the last 24 h is reached. */
export function turnCapReached(store, limits) {
  return store.usage("turn", "*", DAY_MS).count >= limits.global_turns_per_day;
}

export function recordTurn(store) {
  store.recordUsage("turn", "*");
}

/** Per-IP hourly search limit; { ok } or { ok: false, retryAfter }. */
export function checkSearchLimit(store, { visitor, limits }) {
  const used = store.usage("search", `ip:${visitor.ipKey}`, HOUR_MS);
  if (used.count >= limits.ip_searches_per_hour) return { ok: false, retryAfter: retryAfter(store, used.oldest, HOUR_MS) };
  return { ok: true };
}

/** Whether this IP may get another generated answer this hour, inside the deployment-wide hourly cap. */
export function answerAllowed(store, { visitor, limits }) {
  return store.usage("answer", `ip:${visitor.ipKey}`, HOUR_MS).count < limits.ip_answers_per_hour
    && store.usage("answer", "*", HOUR_MS).count < limits.global_answers_per_hour;
}

export function recordAnswer(store, { visitor }) {
  store.recordUsage("answer", `ip:${visitor.ipKey}`);
  store.recordUsage("answer", "*");
}

/** Usage and limits for one visitor, for the staff status tool. */
export function describeVisitorLimits(store, { site, visitor, chatId, limits }) {
  const keys = visitorKeys(site, visitor);
  const eff = effectiveLimits(store, { site, visitor, chatId, limits });
  const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
  const block = (scope, key) => {
    const row = key ? store.getBlock(scope, key) : null;
    return row ? { reason: row.reason, by: row.created_by, expires: iso(row.expires_at) || "never" } : null;
  };
  const override = (row) => (row ? { messages_per_day: row.messages_per_day, by: row.created_by, expires: iso(row.expires_at) } : null);
  return {
    ip: keys.ip,
    user: visitor.user ? { id: visitor.user.id, name: visitor.user.name } : null,
    usage_24h: keys.user
      ? { user_messages: store.usage("message", `user:${keys.user}`, DAY_MS).count }
      : { ip_messages: store.usage("message", `ip:${keys.ip}`, DAY_MS).count, ip_new_chats: store.usage("chat", `ip:${keys.ip}`, DAY_MS).count },
    chat_visitor_messages: chatId ? store.countChatVisitorMessages(chatId) : null,
    limits: keys.user
      ? { user_messages_per_day: eff.userMessagesPerDay, chat_messages: eff.chatMessages }
      : { ip_messages_per_day: eff.ipMessagesPerDay, ip_chats_per_day: eff.ipChatsPerDay, chat_messages: eff.chatMessages },
    overrides: { ip: override(eff.overrides.ip), user: override(eff.overrides.user), chat: override(eff.overrides.chat) },
    blocks: { ip: block("ip", keys.ip), user: block("user", keys.user) },
    global_turns_24h: store.usage("turn", "*", DAY_MS).count,
    global_turns_per_day: limits.global_turns_per_day,
  };
}

/** Usage against the limits that apply to this visitor (overrides included), for the staff thread parent. */
export function usageSummary(store, { site, visitor, chatId, limits }) {
  const keys = visitorKeys(site, visitor);
  const eff = effectiveLimits(store, { site, visitor, chatId, limits });
  const chat = { used: store.countChatVisitorMessages(chatId), limit: eff.chatMessages };
  if (keys.user) {
    return { messages: { used: store.usage("message", `user:${keys.user}`, DAY_MS).count, limit: eff.userMessagesPerDay }, chats: null, chat };
  }
  return {
    messages: { used: store.usage("message", `ip:${keys.ip}`, DAY_MS).count, limit: eff.ipMessagesPerDay },
    chats: { used: store.usage("chat", `ip:${keys.ip}`, DAY_MS).count, limit: eff.ipChatsPerDay },
    chat,
  };
}
