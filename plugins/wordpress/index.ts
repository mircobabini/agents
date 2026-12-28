import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addFilter } from "@/lib/plugins/hooks";
import { isUpstreamUrl } from "@/lib/plugin-secret-forms";
import type { PluginSessionRequest, PluginUserSecretForm, StrangerAgentsPlugin } from "@/lib/plugins/types";

// WordPress sites as personal connections. Each site in config/wordpress.json (untracked;
// see config/wordpress.example.json) becomes a Settings form where a person saves their own
// username and application password, and, with `sessions.connections` on, a session
// connection their panes reach as AGENTS_WORDPRESS_<ID>_API (the site's /wp-json root).
// Sessions may read (posts, media, taxonomies and terms), create or change drafts, set the
// details of media the same person uploaded, and, only where the site opts in with
// `updatePublished`, change the content fields of published posts, backdate them, and set their
// author. Nothing they send can change a post's status (publish, unpublish, schedule, trash) or
// delete; a date in the future (which would schedule a published post) and an author who has no
// published posts on the site are refused.

export type WordPressSite = {
  /** Lowercase id: the connection is "wordpress-<id>", the env var AGENTS_WORDPRESS_<ID>_API. */
  id: string;
  label: string;
  /** Site home URL, https (http only for local hosts). */
  url: string;
  /** REST bases sessions may draft in (default posts and pages). */
  postTypes: string[];
  /** Taxonomy REST bases whose terms sessions may read: categories and tags, plus any listed. */
  taxonomies: string[];
  /** Sessions may change the content fields of published posts (default off; WordPress revisions are the undo). */
  updatePublished: boolean;
  /** Meta keys sessions may set on published posts (default none). Drafts aren't limited by it. */
  metaAllowlist: string[];
};

type Values = Record<string, string>;

const SITE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REST_BASE_RE = /^[a-z0-9_-]{1,64}$/;
/** What a session may set `status` to, and the statuses of posts it may change. */
const WRITE_STATUSES = new Set(["draft", "pending"]);
const EDITABLE_STATUSES = new Set(["draft", "pending", "auto-draft"]);
const STATUS_WORDS: Record<string, string> = { publish: "published", future: "scheduled", private: "private", trash: "in the trash" };
/** Raw uploads only: a multipart or form body fills PHP's $_POST, which WordPress reads `rest_route` from. */
const MEDIA_TYPE_RE = /^(image\/(png|jpe?g|gif|webp|avif)|application\/pdf)\s*(;|$)/i;
/** Query keys WordPress acts on before routing: a different route or method than the path says. */
const ROUTING_KEYS = ["rest_route", "_method"];
/** Core wp/v2 routes that are never a post type or taxonomy, whatever the config says. */
const RESERVED_BASES = new Set([
  "media", "users", "types", "taxonomies", "search", "settings", "plugins", "themes", "comments", "statuses",
  "blocks", "block-types", "block-directory", "block-renderer", "block-patterns", "menus", "menu-items", "menu-locations",
  "navigation", "sidebars", "widgets", "widget-types", "templates", "template-parts", "global-styles", "font-families",
  "font-collections", "pattern-directory", "application-passwords", "batch",
]);
const DEFAULT_TAXONOMIES = ["categories", "tags"];
/** Media details a session may set on its own uploads. */
const MEDIA_FIELDS = new Set(["alt_text", "title", "caption", "description"]);
/** Fields a session may change on a published post (plus the site's taxonomy fields). */
const LIVE_FIELDS = ["title", "content", "excerpt", "featured_media", "author", "date", "date_gmt"];
/** Query parameters allowed on GET wp/v2/users (public author lookup; blocks email/role probing). */
const USER_LIST_QUERY_KEYS = new Set(["has_published_posts", "context", "search", "include", "per_page", "page", "_fields", "order", "orderby"]);
const USER_LIST_ORDERBY = new Set(["id", "name", "slug"]);
/** The date-time shape WordPress's rest_parse_date takes: seconds required, optional fraction and offset. */
const WP_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}(?::\d{2})?)?$/;
const META_KEY_RE = /^[A-Za-z0-9_:.-]{1,191}$/;
/** Meta keys that read like core post fields: refused so nothing looks like a status, author, slug or date change. */
const RESERVED_META_RE = /^_?(post_)?(status|author|name|slug|date|date_gmt|modified|password|type|parent|id)$/i;

/** Sites from config/wordpress.json; malformed entries are skipped with a warning. */
export function loadWordPressSites(raw?: unknown): WordPressSite[] {
  let config = raw;
  if (config === undefined) {
    try {
      config = JSON.parse(readFileSync(join(process.cwd(), "config", "wordpress.json"), "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") console.warn("[wordpress] Couldn't read config/wordpress.json:", err instanceof Error ? err.message : err);
      return [];
    }
  }
  const list = (config as { sites?: unknown } | null)?.sites;
  const sites: WordPressSite[] = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const s = entry as Partial<WordPressSite> | null;
    const types = s?.postTypes === undefined ? ["posts", "pages"] : s.postTypes;
    const taxonomies = s?.taxonomies === undefined ? [] : s.taxonomies;
    const bases = (list: unknown) => Array.isArray(list) && list.every((t) => typeof t === "string" && REST_BASE_RE.test(t) && !RESERVED_BASES.has(t));
    if (!s || typeof s.id !== "string" || !SITE_ID_RE.test(s.id) || typeof s.label !== "string" || !s.label.trim()
      || !isUpstreamUrl(siteRoot(s.url)) || !bases(types) || !bases(taxonomies)
      || (taxonomies as string[]).some((t) => (types as string[]).includes(t))
      || (s.updatePublished !== undefined && typeof s.updatePublished !== "boolean")
      || (s.metaAllowlist !== undefined && !(Array.isArray(s.metaAllowlist) && s.metaAllowlist.every((k) => typeof k === "string" && META_KEY_RE.test(k))))
      || sites.some((x) => x.id === s.id)) {
      console.warn("[wordpress] Ignoring a malformed or duplicate site in config/wordpress.json", typeof s?.id === "string" ? s.id : "");
      continue;
    }
    sites.push({
      id: s.id, label: s.label.trim(), url: siteRoot(s.url)!, postTypes: [...new Set(types as string[])],
      taxonomies: [...new Set([...DEFAULT_TAXONOMIES, ...(taxonomies as string[])])],
      updatePublished: s.updatePublished === true,
      metaAllowlist: [...new Set((s.metaAllowlist ?? []) as string[])],
    });
  }
  return sites;
}

function siteRoot(url: unknown): string | undefined {
  return typeof url === "string" ? url.trim().replace(/\/+$/, "") : undefined;
}

export function restRoot(site: WordPressSite): string {
  return `${site.url}/wp-json`;
}

function authHeader(values: Values): Record<string, string> {
  // WordPress shows application passwords in groups of four; it ignores the spaces.
  const pass = values.applicationPassword.replace(/\s+/g, "");
  return { authorization: `Basic ${Buffer.from(`${values.username}:${pass}`).toString("base64")}` };
}

async function wpGet(site: WordPressSite, values: Values, path: string, fetchImpl: typeof fetch): Promise<Response> {
  return fetchImpl(`${restRoot(site)}/${path}`, {
    headers: { ...authHeader(values), accept: "application/json", "user-agent": "stranger-agents" },
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
}

/** Who the saved username and application password sign in as. */
export async function testWordPressConnection(site: WordPressSite, values: Values, fetchImpl: typeof fetch = fetch): Promise<{ account: string }> {
  let res: Response;
  try {
    res = await wpGet(site, values, "wp/v2/users/me?context=edit&_fields=id,name,username,roles", fetchImpl);
  } catch {
    throw new Error(`Couldn't reach ${site.label}. Try again, or ask an admin to check its URL.`);
  }
  if (res.status >= 300 && res.status < 400) throw new Error(`${site.label} redirected the check (${res.status}); ask an admin to check its configured URL.`);
  if (res.status === 401 || res.status === 403) {
    throw new Error(`${site.label} didn't accept that username and application password. Check both, and that application passwords are allowed on the site.`);
  }
  if (res.status === 404) throw new Error(`${site.label} has no REST API at ${restRoot(site)}.`);
  if (!res.ok) throw new Error(`${site.label} answered ${res.status} to the check.`);
  const me = (await res.json().catch(() => null)) as { id?: unknown; name?: unknown; username?: unknown; roles?: unknown } | null;
  if (!me || typeof me.id !== "number") throw new Error(`${site.label} didn't say who that is; is ${restRoot(site)} a WordPress REST API?`);
  const name = typeof me.name === "string" && me.name ? me.name : `user ${me.id}`;
  const login = typeof me.username === "string" && me.username ? ` (${me.username})` : "";
  const roles = Array.isArray(me.roles) && me.roles.length ? `, ${me.roles.filter((r) => typeof r === "string").join(", ")}` : "";
  return { account: `${name}${login}${roles}` };
}

function queryKeys(search: string): string[] {
  return [...new URLSearchParams(search).keys()];
}

/** A text field as WordPress takes it: a string, or `{ raw: string }` and nothing else. */
function isTextField(v: unknown): boolean {
  if (typeof v === "string") return true;
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 1 && keys[0] === "raw" && typeof (v as { raw: unknown }).raw === "string";
}

const isNonNegInt = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;

function parseJsonObject(req: PluginSessionRequest): Record<string, unknown> | string {
  if (!/^application\/json\s*(;|$)/i.test(req.contentType ?? "")) return "Send fields as JSON (Content-Type: application/json).";
  let fields: unknown;
  try {
    fields = JSON.parse(req.body?.toString("utf8") || "{}");
  } catch {
    return "The request body isn't valid JSON.";
  }
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return "The request body must be a JSON object of fields.";
  return fields as Record<string, unknown>;
}

/** Fields for a published post: content only, each in the shape WordPress takes. Null when fine. */
function checkLiveFields(site: WordPressSite, body: Record<string, unknown>): string | null {
  const taxonomies = new Set(site.taxonomies);
  const allowedMeta = new Set(site.metaAllowlist);
  const fields = [...LIVE_FIELDS, ...(allowedMeta.size ? ["meta"] : []), ...taxonomies];
  for (const [key, value] of Object.entries(body)) {
    if (["title", "content", "excerpt"].includes(key)) {
      if (!isTextField(value)) return `\`${key}\` must be a string (or { "raw": string }).`;
    } else if (key === "featured_media") {
      if (!isNonNegInt(value)) return "`featured_media` must be a media id.";
    } else if (key === "author" || key === "date" || key === "date_gmt") {
      // Checked against the site in checkAuthor and checkPastDates.
    } else if (taxonomies.has(key)) {
      if (!Array.isArray(value) || !value.every(isNonNegInt)) return `\`${key}\` must be a list of term ids.`;
    } else if (key === "meta" && allowedMeta.size) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return "`meta` must be an object of meta keys.";
      // The core-field guard wins even over a key an admin listed.
      const reserved = Object.keys(value).find((k) => RESERVED_META_RE.test(k));
      if (reserved) return `The meta key "${reserved}" isn't allowed through the session proxy.`;
      const unlisted = Object.keys(value).find((k) => !allowedMeta.has(k));
      if (unlisted) return `The meta key "${unlisted}" isn't in ${site.label}'s metaAllowlist for published posts.`;
    } else {
      return `Sessions can change only ${fields.join(", ")} on a published post; \`${key}\` isn't one of them.`;
    }
  }
  return null;
}

/**
 * An author a session may set: a user id that already has published posts on the site (the
 * people with a byline), checked with the site. Null when fine.
 */
async function checkAuthor(site: WordPressSite, values: Values, author: unknown, fetchImpl: typeof fetch): Promise<string | null> {
  if (typeof author !== "number" || !Number.isInteger(author) || author < 1) return "`author` must be a WordPress user id.";
  const res = await readJson(site, values, `wp/v2/users?include=${author}&has_published_posts=true&_fields=id`, fetchImpl);
  if (!res) return `Couldn't check that author with ${site.label}. Try again.`;
  if (res.status < 200 || res.status >= 300) return `${site.label} answered ${res.status} when checking that author.`;
  const found = Array.isArray(res.body) && res.body.some((u) => (u as { id?: unknown } | null)?.id === author);
  return found ? null : `User ${author} has no published posts on ${site.label}; sessions can only set an author who does.`;
}

/** UTC milliseconds for a WordPress date string, given the offset (minutes) to assume when it names none. */
function wpDateMs(value: string, defaultOffsetMin: number): number | null {
  const m = WP_DATE_RE.exec(value);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const local = Date.UTC(y, mo - 1, d, h, mi, s);
  const t = new Date(local);
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null;
  let offset = defaultOffsetMin;
  if (m[7] === "Z") offset = 0;
  else if (m[7]) {
    const [hh, mm = "0"] = m[7].slice(1).split(":");
    offset = (m[7][0] === "-" ? -1 : 1) * (Number(hh) * 60 + Number(mm));
  }
  return local - offset * 60_000;
}

/**
 * `date`/`date_gmt` on a published post must be now or earlier: WordPress turns a published post
 * with a future date into a scheduled one, which takes it off the site. `date` without an offset
 * is in the site's time zone, read from the REST index. Null when fine.
 */
async function checkPastDates(site: WordPressSite, values: Values, body: Record<string, unknown>, fetchImpl: typeof fetch, now = Date.now()): Promise<string | null> {
  for (const key of ["date", "date_gmt"] as const) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (typeof value !== "string") return `\`${key}\` must be a date like 2026-01-31T09:00:00.`;
    let offsetMin = 0;
    if (key === "date" && !/(Z|[+-]\d{2}(:\d{2})?)$/.test(value)) {
      const index = await readJson(site, values, "?_fields=gmt_offset", fetchImpl);
      const hours = Number(index?.body?.gmt_offset);
      if (!index || index.status < 200 || index.status >= 300 || index.body?.gmt_offset === undefined || !Number.isFinite(hours)) {
        return `Couldn't read ${site.label}'s time zone to check that date. Try again, or send \`date_gmt\`.`;
      }
      offsetMin = Math.round(hours * 60);
    }
    const ms = wpDateMs(value, offsetMin);
    if (ms === null) return `\`${key}\` must be a date like 2026-01-31T09:00:00.`;
    if (ms > now) return `That post is published; a future \`${key}\` would schedule it and take it off the site. Use now or an earlier date, or schedule it in WordPress.`;
  }
  return null;
}

async function readJson(site: WordPressSite, values: Values, path: string, fetchImpl: typeof fetch): Promise<{ status: number; body: Record<string, unknown> | null } | null> {
  try {
    const res = await wpGet(site, values, path, fetchImpl);
    const body = res.ok ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
    return { status: res.status, body };
  } catch {
    return null;
  }
}

/** Setting a media item's details: JSON text fields only, on an item the same person uploaded. */
async function checkMediaDetails(site: WordPressSite, req: PluginSessionRequest, id: string, fetchImpl: typeof fetch): Promise<string | null> {
  const body = parseJsonObject(req);
  if (typeof body === "string") return `${body} Media details are set as JSON; replacing the file isn't allowed.`;
  const bad = Object.keys(body).find((k) => !MEDIA_FIELDS.has(k));
  if (bad !== undefined) return `Sessions can set only ${[...MEDIA_FIELDS].join(", ")} on media; \`${bad}\` isn't one of them.`;
  if (Object.hasOwn(body, "alt_text") && typeof body.alt_text !== "string") return "`alt_text` must be a string.";
  const badText = ["title", "caption", "description"].find((k) => Object.hasOwn(body, k) && !isTextField(body[k]));
  if (badText) return `\`${badText}\` must be a string (or { "raw": string }).`;
  const [item, me] = await Promise.all([
    readJson(site, req.values, `wp/v2/media/${id}?context=edit&_fields=author`, fetchImpl),
    readJson(site, req.values, "wp/v2/users/me?_fields=id", fetchImpl),
  ]);
  if (!item || !me) return `Couldn't check who uploaded that media item with ${site.label}. Try again.`;
  if (item.status === 404) return `There's no media item ${id} on ${site.label} that this account can edit.`;
  if (item.status === 401 || item.status === 403) return `This account can't edit media item ${id} on ${site.label}; sessions can only change media this account uploaded.`;
  if (item.status < 200 || item.status >= 300) return `${site.label} answered ${item.status} when checking that media item.`;
  const author = item.body?.author;
  const self = me.body?.id;
  if (typeof author !== "number" || typeof self !== "number") return `${site.label} didn't say who uploaded that media item.`;
  return author === self ? null : "Sessions can only change media this account uploaded.";
}

/**
 * The session-proxy rule for one site.
 * Reads: the site's post types, media, the configured taxonomies' terms, types, taxonomies,
 * search, the person's own user, and the users who have published posts (view context).
 * Writes: create a post of an allowed type as draft or pending; change a post that is still a
 * draft or pending; with `updatePublished`, change the content fields of a published post and
 * set its date (now or earlier) and author; `author` anywhere must have published posts; upload
 * an image or PDF, and set alt text, title, caption and description on media this account
 * uploaded. Updates may not carry `status` at all, so no write can publish, unpublish,
 * schedule or trash, even if the post changes state between the check and the write. No
 * deletes, no body `id`, no query string on writes, nothing that reroutes.
 */
export async function checkWordPressRequest(site: WordPressSite, req: PluginSessionRequest, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const seg = req.path.split("/");
  if (seg[0] !== "wp" || seg[1] !== "v2" || seg.length < 3) return "Sessions can only use the core WordPress REST API (wp/v2/...).";
  const [base, id, extra] = seg.slice(2);
  const types = new Set(site.postTypes);
  const keys = queryKeys(req.search);
  if (keys.some((k) => ROUTING_KEYS.includes(k.toLowerCase()))) return "That query parameter isn't allowed through the session proxy.";
  const isId = (v: string | undefined) => v !== undefined && /^\d{1,12}$/.test(v);

  if (req.method === "GET") {
    if (seg.length > 4) return "That WordPress path isn't open to sessions.";
    if (types.has(base) || base === "media" || site.taxonomies.includes(base)) return id === undefined || isId(id) ? null : "That WordPress path isn't open to sessions.";
    if (base === "users") {
      if (id === "me") return null;
      // The site's bylines (people with published posts), in the public view context: how a
      // session finds the author id to set. Never other users or their edit-context details.
      const q = new URLSearchParams(req.search);
      const listed = q.get("has_published_posts");
      const context = q.get("context");
      // PHP keeps the last of a repeated key (and makes `x[]` an array), so each may appear once, plainly.
      const once = (name: string) => keys.filter((k) => k === name || k.startsWith(`${name}[`)).length <= 1 && !keys.some((k) => k.startsWith(`${name}[`));
      if (id !== undefined || listed === null || /^(|0|false)$/i.test(listed) || !once("has_published_posts") || !once("context")
        || (context !== null && context !== "view")) {
        return "Sessions can only read their own WordPress user (wp/v2/users/me) or list authors with published posts (wp/v2/users?has_published_posts=true).";
      }
      const badKey = keys.find((k) => !USER_LIST_QUERY_KEYS.has(k));
      if (badKey !== undefined) return `Query parameter \`${badKey}\` isn't allowed on wp/v2/users.`;
      const orderby = q.get("orderby");
      if (!once("orderby") || (orderby !== null && !USER_LIST_ORDERBY.has(orderby))) {
        return "On wp/v2/users, `orderby` may only be id, name, or slug.";
      }
      return null;
    }
    if (base === "types" || base === "taxonomies") return id === undefined || REST_BASE_RE.test(id) ? null : "That WordPress path isn't open to sessions.";
    if (base === "search") return id === undefined ? null : "That WordPress path isn't open to sessions.";
    return "That WordPress path isn't open to sessions.";
  }

  if (!["POST", "PUT", "PATCH"].includes(req.method)) return "Sessions can't delete in WordPress; do that on the site.";
  if (req.search && req.search !== "?") return "Writes through the session proxy can't carry a query string; send fields in the JSON body.";
  if (extra !== undefined) return "That WordPress path isn't open to sessions.";

  if (base === "media") {
    if (id === undefined) {
      if (req.method !== "POST") return "Upload media with POST.";
      if (!MEDIA_TYPE_RE.test(req.contentType ?? "")) return "Upload the file as the raw body with its own Content-Type (image or PDF) and a Content-Disposition filename; multipart isn't accepted.";
      return null;
    }
    if (!isId(id)) return "That WordPress path isn't open to sessions.";
    return checkMediaDetails(site, req, id, fetchImpl);
  }

  if (!types.has(base)) return `Sessions can only draft ${[...types].join(", ")} on ${site.label}.`;
  if (id !== undefined && !isId(id)) return "That WordPress path isn't open to sessions.";
  if (id === undefined && req.method !== "POST") return "Create posts with POST.";
  const body = parseJsonObject(req);
  if (typeof body === "string") return body;
  // WordPress reads JSON params before URL params, so a body `id` would aim the write at a post this check never saw.
  if (Object.hasOwn(body, "id")) return "Leave `id` out of the body; the post is the one in the path.";
  if (Object.keys(body).some((k) => ROUTING_KEYS.includes(k.toLowerCase()))) return "That field isn't allowed through the session proxy.";

  if (id === undefined) {
    if (Object.hasOwn(body, "status") && !(typeof body.status === "string" && WRITE_STATUSES.has(body.status))) {
      return "Sessions can only save drafts (status \"draft\" or \"pending\"). Publish from WordPress after review.";
    }
    return Object.hasOwn(body, "author") ? checkAuthor(site, req.values, body.author, fetchImpl) : null;
  }

  // An update never carries a status, so it leaves the status as it is even if the post changes
  // state between this check and the write.
  if (Object.hasOwn(body, "status")) return "Sessions can't change a post's status; leave `status` out. Publish, unpublish, schedule or trash in WordPress.";
  const current = await readJson(site, req.values, `wp/v2/${base}/${id}?context=edit&_fields=status`, fetchImpl);
  if (!current) return `Couldn't check that post's status with ${site.label}. Try again.`;
  if (current.status === 404) return `There's no ${base} item ${id} on ${site.label} that this account can edit.`;
  if (current.status < 200 || current.status >= 300) return `${site.label} answered ${current.status} when checking that post's status.`;
  const status = current.body?.status;
  if (typeof status === "string" && EDITABLE_STATUSES.has(status)) {
    return Object.hasOwn(body, "author") ? checkAuthor(site, req.values, body.author, fetchImpl) : null;
  }
  const singular = base.replace(/s$/, "");
  if (status === "publish") {
    if (!site.updatePublished) return `That ${singular} is published; sessions can only change drafts on ${site.label}. Edit it in WordPress, or save the changes as a new draft.`;
    const refusal = checkLiveFields(site, body)
      ?? await checkPastDates(site, req.values, body, fetchImpl)
      ?? (Object.hasOwn(body, "author") ? await checkAuthor(site, req.values, body.author, fetchImpl) : null);
    if (refusal) return refusal;
    liveUpdates.set(req, `${site.id} ${req.method} wp/v2/${base}/${id}`);
    return null;
  }
  const said = typeof status === "string" ? STATUS_WORDS[status] ?? `"${status}"` : "not a draft";
  return `That ${singular} is ${said}; sessions can't change it. Edit it in WordPress.`;
}

/** Approved changes to published posts, logged once the site answers (wordPressResult). */
const liveUpdates = new WeakMap<PluginSessionRequest, string>();

/**
 * After the site answered a proxied request: a change to a published post goes to the server log
 * with its result, as method, path (with the post id) and status, never a body or credentials.
 * Every call is also in connection_proxy_log.
 */
export function wordPressResult(req: PluginSessionRequest, status: number): void {
  const what = liveUpdates.get(req);
  if (what) console.info(`[wordpress] live update ${what} -> ${status}`);
}

export function wordPressForm(site: WordPressSite, fetchImpl?: typeof fetch): PluginUserSecretForm {
  return {
    plugin: `wordpress-${site.id}`,
    label: `${site.label} (WordPress)`,
    description: `Your username and an application password for ${new URL(site.url).host}. Chats you start can read the site and make drafts as you${site.updatePublished ? ", and update published posts" : ""}.`,
    helpUrl: `${site.url}/wp-admin/profile.php#application-passwords-section`,
    helpLabel: "Create an application password in your WordPress profile",
    fields: [
      { key: "username", label: "WordPress username", secret: false },
      { key: "applicationPassword", label: "Application password" },
    ],
    test: (values) => testWordPressConnection(site, values, fetchImpl),
    session: {
      upstream: restRoot(site),
      headers: authHeader,
      check: (req) => checkWordPressRequest(site, req, fetchImpl),
      onResult: wordPressResult,
      forwardRequestHeaders: ["content-disposition"],
      forwardResponseHeaders: ["x-wp-total", "x-wp-totalpages"],
      maxBodyBytes: 20 * 1024 * 1024,
    },
  };
}

const wordpressPlugin: StrangerAgentsPlugin = {
  name: "wordpress",
  label: "WordPress",
  description: "Per-person WordPress application passwords for sites in config/wordpress.json; sessions save drafts (and, where a site opts in, update published posts) as that person",

  register() {
    const forms = loadWordPressSites().map((site) => wordPressForm(site));
    if (!forms.length) return;
    addFilter("settings:userSecrets", (list: PluginUserSecretForm[]) => [...list, ...forms]);
  },
};

export default wordpressPlugin;
