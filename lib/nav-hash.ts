/** Center-view deep links in the URL hash (`#chat/<id>`, `#settings`, plugin slugs). */

export type NavState = {
  view: string;
  threadId?: string;
  appId?: string;
  /** Old "#chats/[project:Name]" or "#chats/[agent:id]" links open the inbox scoped instead. */
  legacyChatsSearch?: string;
};

const APP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function encodeNavHash(state: NavState): string {
  if (state.view === "chat" && state.threadId) return `#chat/${state.threadId}`;
  if (state.view === "apps") return state.appId && APP_SLUG_RE.test(state.appId) ? `#apps/${state.appId}` : "#apps";
  if (state.view === "projects") return "#projects";
  if (state.view === "agents") return "#agents";
  if (state.view === "feeds") return "#feeds";
  if (state.view === "workspaces") return "#workspaces";
  if (state.view === "skills") return "#skills";
  if (state.view === "dashboard") return "#dashboard";
  if (state.view === "debug") return "#debug";
  if (state.view === "settings") return "#settings";
  // Generic fallback for plugin views — round-trips any
  // simple-slug view id so plugin tabs deep-link and survive reload.
  if (state.view && /^[a-z0-9-]+$/.test(state.view)) return `#${state.view}`;
  return "";
}

export function decodeNavHash(hash: string): NavState {
  const h = hash.replace(/^#/, "");
  if (h.startsWith("chat/")) return { view: "chat", threadId: h.slice(5) };
  if (h.startsWith("chats/")) return { view: "chat", legacyChatsSearch: decodeURIComponent(h.slice(6)) };
  if (h === "chats") return { view: "chat" };
  if (h === "apps") return { view: "apps" };
  if (h.startsWith("apps/")) {
    const appId = h.slice(5);
    return APP_SLUG_RE.test(appId) ? { view: "apps", appId } : { view: "apps" };
  }
  if (h === "projects") return { view: "projects" };
  if (h === "agents") return { view: "agents" };
  if (h === "feeds") return { view: "feeds" };
  if (h === "workspaces") return { view: "workspaces" };
  if (h === "skills") return { view: "skills" };
  if (h === "dashboard") return { view: "dashboard" };
  if (h === "debug") return { view: "debug" };
  if (h === "settings") return { view: "settings" };
  // Generic fallback for plugin views — any simple-slug hash
  // restores that view id. Unknown slugs render via the sidebar:views lookup.
  if (/^[a-z0-9-]+$/.test(h)) return { view: h };
  return { view: "chat" };
}

/**
 * `#new?workspace=<id>&prompt=<text>`: open a new chat in that workspace with the
 * prompt in the composer. Nothing is sent: the person reads it and presses Send,
 * so a link can't run anything unseen. Both parts are optional.
 */
export type NewChatLink = { workspaceId: string | null; prompt: string };

// Kept short so a link can't hide much below the fold of the composer.
export const NEW_CHAT_PROMPT_MAX = 2000;

export function decodeNewChatHash(hash: string): NewChatLink | null {
  const h = hash.replace(/^#/, "");
  if (h !== "new" && !h.startsWith("new?")) return null;
  const q = new URLSearchParams(h.slice(4));
  const ws = q.get("workspace")?.trim() || null;
  if (ws && !/^[A-Za-z0-9_:-]{1,100}$/.test(ws)) return null;
  return { workspaceId: ws, prompt: (q.get("prompt") ?? "").slice(0, NEW_CHAT_PROMPT_MAX) };
}

// Sign-in redirects drop the hash, so the login page keeps a new-chat link here.
// localStorage, not sessionStorage: a magic-link sign-in finishes in a new tab.
// Short-lived, and only read when the app opens with no hash of its own.
const NEW_CHAT_STASH = "agents:new-chat-link";
const NEW_CHAT_STASH_TTL_MS = 15 * 60 * 1000;

/** Called on every login page load: keeps a new-chat link, and drops a stale one otherwise. */
export function stashNewChatHash(hash: string, now = Date.now()): void {
  try {
    if (decodeNewChatHash(hash)) localStorage.setItem(NEW_CHAT_STASH, JSON.stringify({ hash, at: now }));
    else localStorage.removeItem(NEW_CHAT_STASH);
  } catch {}
}

/** The new-chat link this load should open: the URL's own, else a fresh one stashed before sign-in. "" when none. */
export function pendingNewChatHash(now = Date.now()): string {
  if (typeof window === "undefined") return "";
  const own = window.location.hash;
  if (decodeNewChatHash(own)) return own;
  // Any other deep link wins over the stash.
  if (own && own !== "#") return "";
  try {
    const raw = localStorage.getItem(NEW_CHAT_STASH);
    const s = raw ? JSON.parse(raw) : null;
    if (s && typeof s.hash === "string" && typeof s.at === "number" && now - s.at < NEW_CHAT_STASH_TTL_MS && decodeNewChatHash(s.hash)) return s.hash;
  } catch {}
  return "";
}

export function clearNewChatStash(): void {
  try { localStorage.removeItem(NEW_CHAT_STASH); } catch {}
}

/** Absolute URL for a new-chat link (see decodeNewChatHash). */
export function newChatLinkUrl(origin: string, link: { workspaceId?: string | null; prompt?: string }): string {
  const q = new URLSearchParams();
  if (link.workspaceId) q.set("workspace", link.workspaceId);
  if (link.prompt) q.set("prompt", link.prompt);
  const qs = q.toString().replace(/\+/g, "%20");
  return `${origin}/#new${qs ? `?${qs}` : ""}`;
}

/** Absolute URL that reopens a chat (the app is served from the origin root). */
export function chatLinkUrl(threadId: string, origin: string): string {
  return `${origin}/${encodeNavHash({ view: "chat", threadId })}`;
}
