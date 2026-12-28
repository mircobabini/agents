import { normalizeEmberOrigin } from "../ember/config.js";

export const DEFAULT_WEBCHAT_PORT = 8794;
// Site ids are matched lowercased, in the charset WordPress sanitize_key() leaves.
const SITE_ID_RE = /^[a-z0-9_-]{1,64}$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const DEFAULT_LIMITS = Object.freeze({
  ip_messages_per_day: 30,
  ip_chats_per_day: 5,
  user_messages_per_day: 100,
  chat_messages: 60,
  global_turns_per_day: 400,
  ip_searches_per_hour: 60,
  ip_answers_per_hour: 20,
  global_answers_per_hour: 300,
});

export const DEFAULT_MESSAGES = Object.freeze({
  rate_limited: "You've sent a lot of messages. Please try again later.",
  blocked: "Sorry, chat isn't available right now.",
  ended: "This chat has ended. Start a new chat if you need more help.",
  disabled: "Chat is turned off right now. Please try again later.",
  turn_cap: "Thanks! A member of our team will reply here as soon as they can.",
  chat_full: "This chat has reached its message limit. Please start a new chat.",
  error: "Sorry, I couldn't answer that just now. Our team can see this chat and may reply here.",
});

function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function fromEnv(name) {
  return name ? String(process.env[name] || "").trim() : "";
}

function normalizeSearchUrl(value) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) return null;
  return url.href.replace(/\/+$/, "");
}

/** An origin (`https://host[:port]`, http only for localhost), or null. */
export function normalizeOrigin(value) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    return null;
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && local))) return null;
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  return url.origin;
}

function originList(raw, label, errors) {
  if (raw === undefined || raw === null) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  const origins = new Set();
  for (const value of list) {
    const origin = normalizeOrigin(value);
    if (origin) origins.add(origin);
    else errors.push(`${label}: ${JSON.stringify(value)} is not an https origin (scheme://host[:port], http only for localhost)`);
  }
  return origins;
}

/**
 * Normalize platforms.webchat into runnable settings, collecting problems in `errors`.
 * Returns { settings, errors }; settings is null when the platform is absent or unusable.
 * enabled: false with sites configured is a kill switch (listener up, new messages get 503).
 */
export function normalizeWebchatConfig(raw, { deployment = null } = {}) {
  const errors = [];
  if (!raw || typeof raw !== "object") return { settings: null, errors };
  const sites = new Map();
  for (const [rawId, site] of Object.entries(raw.sites && typeof raw.sites === "object" ? raw.sites : {})) {
    const id = rawId.toLowerCase();
    if (!SITE_ID_RE.test(id)) {
      errors.push(`sites.${rawId}: site id must be 1-64 chars of a-z 0-9 _ - (as WordPress sanitize_key leaves it)`);
      continue;
    }
    const secret = String(site?.secret || fromEnv(site?.secret_env)).trim();
    if (secret.length < 16) {
      errors.push(`sites.${id}: secret (${site?.secret_env || "secret_env unset"}) missing or shorter than 16 chars`);
      continue;
    }
    sites.set(id, {
      id,
      secret,
      allowed: site?.allowed !== false,
      origins: originList(site?.origins, `sites.${id}.origins`, errors),
      adminOrigins: originList(site?.admin_origins, `sites.${id}.admin_origins`, errors) || new Set(),
    });
  }
  if (!sites.size) {
    errors.push("no usable sites (sites.<id>.secret_env must name an env var holding a >=16 char secret)");
    return { settings: null, errors };
  }

  const ember = raw.ember && typeof raw.ember === "object" ? raw.ember : {};
  const emberRoomId = String(ember.room_id || "").trim() || null;
  const emberWorkspace = String(ember.workspace || deployment?.platforms?.ember?.workspace || "ember").trim();
  const visitorBotKey = String(ember.visitor_bot_key || fromEnv(ember.visitor_bot_key_env)).trim() || null;
  if (!emberRoomId) errors.push("ember.room_id is not set: chats will not be mirrored to Ember and staff can't take over");
  if (emberRoomId && !visitorBotKey) errors.push(`ember.visitor_bot_key_env (${ember.visitor_bot_key_env || "unset"}) is empty: visitor lines will post through the assistant's bot`);

  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS)) limits[key] = positiveInt(raw.limits?.[key], DEFAULT_LIMITS[key]);
  const messages = { ...DEFAULT_MESSAGES };
  for (const key of Object.keys(DEFAULT_MESSAGES)) {
    if (typeof raw.messages?.[key] === "string" && raw.messages[key].trim()) messages[key] = raw.messages[key].trim();
  }

  const visitorProfile = String(raw.visitor_profile || "").trim() || null;
  if (visitorProfile === "admin" || visitorProfile === "chat") errors.push(`visitor_profile must not be ${visitorProfile}; visitor turns use the built-in tool-less webchat-visitor profile`);
  else if (!visitorProfile && !deployment?.acl?.workspaces?.[String(raw.workspace || "webchat")]?.default_group) {
    errors.push("visitor_profile is not set: visitor turns use the built-in tool-less webchat-visitor profile");
  }
  const staffProfile = String(raw.staff_profile || "").trim() || null;
  if (staffProfile === "admin") errors.push("staff_profile must not be admin");
  const broadTools = (name) => [deployment?.acl?.profiles?.[name], deployment?.acl?.permission_levels?.[name]]
    .some((acl) => Array.isArray(acl?.tools?.allow) && acl.tools.allow.includes("*"));
  if (staffProfile === "chat" || (staffProfile && broadTools(staffProfile))) {
    errors.push(`staff_profile "${staffProfile}" has broad tools; staff command turns are meant for a narrow profile (or leave it unset for the built-in one)`);
  }
  if (deployment && staffProfile && staffProfile !== "admin" && staffProfile !== "chat" && !deployment.profiles?.named?.[staffProfile]) {
    errors.push(`staff_profile "${staffProfile}" is not in profiles.named; staff turns fall back to the default chat profile`);
  }
  if (deployment && visitorProfile && visitorProfile !== "admin" && visitorProfile !== "chat" && !deployment.profiles?.named?.[visitorProfile]) {
    errors.push(`visitor_profile "${visitorProfile}" is not in profiles.named; visitor turns use the built-in tool-less webchat-visitor profile`);
  }

  let search = null;
  if (raw.search && typeof raw.search === "object" && raw.search.enabled !== false) {
    const url = normalizeSearchUrl(raw.search.url || fromEnv(raw.search.url_env));
    const token = String(raw.search.token || fromEnv(raw.search.token_env)).trim() || null;
    if (!url) errors.push(`search.url (${raw.search.url_env || "url_env unset"}) is missing or not https`);
    else {
      search = {
        url,
        path: String(raw.search.path || "/docs/search"),
        token,
        answerModel: String(raw.search.answer_model || "").trim() || null,
        maxResults: Math.min(20, positiveInt(raw.search.max_results, 8)),
        answerResults: Math.min(10, positiveInt(raw.search.answer_results, 5)),
        timeoutMs: positive(raw.search.timeout_ms, 8000),
        answerTimeoutMs: positive(raw.search.answer_timeout_ms, 20_000),
      };
    }
  }

  const port = Number(raw.port);
  return {
    errors,
    settings: {
      enabled: raw.enabled === true,
      host: String(raw.host || "127.0.0.1"),
      port: Number.isInteger(port) && port >= 0 ? port : DEFAULT_WEBCHAT_PORT,
      workspace: String(raw.workspace || "webchat"),
      workspaceLabel: String(raw.workspace_label || "Website chat"),
      sites,
      ember: {
        roomId: emberRoomId,
        workspace: emberWorkspace,
        origin: normalizeEmberOrigin(ember.origin || deployment?.platforms?.ember?.origin) || null,
        visitorBotKey,
      },
      staff: (Array.isArray(raw.staff) ? raw.staff : []).map((id) => String(id || "").trim()).filter(Boolean),
      visitorProfile: visitorProfile === "admin" || visitorProfile === "chat" ? null : visitorProfile,
      // Archiving visitor exchanges to long-term memory (off unless turned on; separate from recall).
      archive: raw.archive === true,
      // Passive memory recall for visitor turns (anonymous visitors: off unless turned on).
      recall: raw.recall === true,
      staffProfile: staffProfile === "admin" ? null : staffProfile,
      staffTools: (Array.isArray(raw.staff_tools) ? raw.staff_tools : []).map((name) => String(name || "").trim()).filter(Boolean),
      assistantAvatarUrl: String(raw.assistant_avatar_url || "").trim() || null,
      promptNote: String(raw.prompt_note || "").trim(),
      limits,
      messages,
      search,
      maxBodyBytes: 16 * 1024,
      maxTextChars: 2000,
      maxQueryChars: 300,
      clockSkewSeconds: 300,
      historyLimit: positiveInt(raw.history_limit, 40),
      pollMs: positive(raw.poll_seconds, 5) * 1000,
      idlePollMs: positive(raw.idle_poll_seconds, 60) * 1000,
      hotWindowMs: positive(raw.hot_minutes, 15) * 60_000,
      mirrorRetryMs: positive(raw.mirror_retry_seconds, 30) * 1000,
      abortGraceMs: positive(raw.abort_grace_ms, 10_000),
      idleCloseMs: positive(raw.idle_close_hours, 24) * 3_600_000,
      retentionMs: positive(raw.retention_days, 30) * 86_400_000,
      turnTimeoutMs: positive(raw.turn_timeout_ms, 5 * 60_000),
    },
  };
}
