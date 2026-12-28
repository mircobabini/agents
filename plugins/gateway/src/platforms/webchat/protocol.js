import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

export const CHAT_ID_RE = /^hc_[0-9a-f]{32}$/;
export const SEARCH_ID_RE = /^hs_[0-9a-f]{32}$/;
const CLIENT_MSG_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;

/** Hex HMAC-SHA256 over "<timestamp>.<payload>" (payload: raw body for POST, path+query for GET). */
export function signHearthPayload(secret, timestamp, payload) {
  return createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
}

/**
 * Check X-Hearth-* headers against the site's secret. Returns { ok: true } or { ok: false, reason }.
 * The signature comparison is constant-time over equal-length buffers.
 */
export function verifyHearthSignature({ secret, timestamp, signature, payload, nowMs = Date.now(), skewSeconds = 300 }) {
  const ts = String(timestamp || "").trim();
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: "bad_timestamp" };
  if (Math.abs(Math.floor(nowMs / 1000) - Number(ts)) > skewSeconds) return { ok: false, reason: "stale_timestamp" };
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(String(signature || "").trim());
  if (!match) return { ok: false, reason: "bad_signature" };
  const expected = Buffer.from(signHearthPayload(secret, ts, payload), "hex");
  const given = Buffer.from(match[1].toLowerCase(), "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "bad_signature" };
  return { ok: true };
}

/** Expand an IPv6 address to 8 hextets, or null. */
function expandIPv6(ip) {
  let addr = ip.toLowerCase().split("%")[0];
  // A trailing dotted IPv4 becomes two hextets.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (v4) {
    const parts = v4[1].split(".").map(Number);
    addr = addr.slice(0, -v4[1].length) + `${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const [head, tail] = addr.includes("::") ? addr.split("::") : [addr, null];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === null ? [] : new Array(8 - left.length - right.length).fill("0");
  const all = [...left, ...fill, ...right];
  return all.length === 8 ? all.map((h) => h.padStart(4, "0")) : null;
}

/** The key an IP is limited and blocked by: the IPv4 address, or the IPv6 /64 prefix. Null when invalid. */
export function ipLimitKey(ip) {
  const value = String(ip || "").trim();
  const kind = isIP(value);
  if (kind === 4) return value;
  if (kind !== 6) return null;
  const hextets = expandIPv6(value);
  if (!hextets) return null;
  // IPv4-mapped (::ffff:a.b.c.d) counts as the IPv4 address.
  if (hextets.slice(0, 5).every((h) => h === "0000") && hextets[5] === "ffff") {
    const n = (parseInt(hextets[6], 16) << 16) | parseInt(hextets[7], 16);
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
  }
  return `${hextets.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

function cleanString(value, max) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  return text ? text.slice(0, max) : null;
}

/** An http(s) URL of at most `max` chars, or null. */
export function cleanHttpUrl(value, max = 500) {
  const url = cleanString(value, max + 1);
  return url && url.length <= max && /^https?:\/\/\S+$/i.test(url) ? url : null;
}

/** A page title: visitor-controlled text, at most 200 chars, control chars stripped. */
export function cleanPageTitle(value) {
  return cleanString(typeof value === "string" ? value.replace(/\s+/g, " ") : value, 200);
}

/**
 * The optional staff-only details for a logged-in visitor (full name, email, levels, edit link).
 * Returned apart from the visitor so they are never stored or shown to the model.
 */
export function parseStaffDetails(raw) {
  if (!raw || typeof raw !== "object") return null;
  const email = cleanString(raw.email, 200);
  const editUrl = cleanHttpUrl(raw.edit_url, 500);
  const details = {
    name: cleanString(raw.name, 120),
    email: email && /^[^\s@<>"'()]+@[^\s@<>"'()]+$/.test(email) ? email : null,
    levels: (Array.isArray(raw.levels) ? raw.levels : []).map((l) => cleanString(l, 80)).filter(Boolean).slice(0, 10),
    editUrl,
  };
  return details.name || details.email || details.levels.length || details.editUrl ? details : null;
}

/** Validate the `visitor` object; returns { visitor, staff } or { error }. staff is only kept for logged-in visitors. */
export function parseVisitor(raw) {
  if (!raw || typeof raw !== "object") return { error: "visitor is required" };
  const ip = cleanString(raw.ip, 64);
  const ipKey = ipLimitKey(ip);
  if (!ipKey) return { error: "visitor.ip must be an IP address" };
  let user = null;
  if (raw.user && typeof raw.user === "object") {
    const id = cleanString(raw.user.id, 64);
    if (!id) return { error: "visitor.user.id is required when user is set" };
    user = {
      id,
      name: cleanString(raw.user.name, 120),
      levels: (Array.isArray(raw.user.levels) ? raw.user.levels : []).map((l) => cleanString(l, 80)).filter(Boolean).slice(0, 10),
    };
  }
  const pageUrl = cleanHttpUrl(raw.page_url, 500);
  return {
    visitor: {
      ip,
      ipKey,
      userAgent: cleanString(raw.user_agent, 300),
      pageUrl,
      pageTitle: cleanPageTitle(raw.page_title),
      user,
    },
    staff: user ? parseStaffDetails(raw.staff) : null,
  };
}

/** Validate a POST /webchat/messages body; returns { message } or { error }. */
export function parseMessageBody(body, { maxTextChars = 2000 } = {}) {
  if (!body || typeof body !== "object") return { error: "body must be a JSON object" };
  const chatId = String(body.chat_id || "");
  if (!CHAT_ID_RE.test(chatId)) return { error: "chat_id must be hc_ followed by 32 lowercase hex chars" };
  const clientMsgId = String(body.client_msg_id || "");
  if (!CLIENT_MSG_ID_RE.test(clientMsgId)) return { error: "client_msg_id must be 8-100 chars of A-Z a-z 0-9 _ -" };
  if (typeof body.text !== "string") return { error: "text is required" };
  const text = body.text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  if (!text) return { error: "text is empty" };
  if (text.length > maxTextChars) return { error: `text is longer than ${maxTextChars} characters` };
  const { visitor, staff, error } = parseVisitor(body.visitor);
  if (error) return { error };
  const searchId = body.context && typeof body.context === "object" && SEARCH_ID_RE.test(String(body.context.search_id || ""))
    ? String(body.context.search_id)
    : null;
  return { message: { chatId, clientMsgId, text, visitor, staff, searchId } };
}

/** Validate a POST /webchat/search body; returns { search } or { error }. */
export function parseSearchBody(body, { maxQueryChars = 300 } = {}) {
  if (!body || typeof body !== "object") return { error: "body must be a JSON object" };
  if (typeof body.query !== "string") return { error: "query is required" };
  const query = body.query.replace(/\s+/g, " ").trim();
  if (!query) return { error: "query is empty" };
  if (query.length > maxQueryChars) return { error: `query is longer than ${maxQueryChars} characters` };
  const { visitor, error } = parseVisitor(body.visitor);
  if (error) return { error };
  return { search: { query, visitor } };
}
