/**
 * "My Chrome" tabs (feature `browser`): tabs the user shares from their own
 * Chrome through the Stranger Agents extension (extensions/my-chrome). The
 * extension attaches chrome.debugger to each shared tab and relays an
 * allowlisted set of CDP commands over /api/browser-ext. A RemoteTab speaks the
 * same viewer protocol and agent API as a server BrowserSession, so the
 * Browser view and the browser_* tools work on it unchanged.
 *
 * Plain JS for the same reason as manager.mjs; state lives on globalThis so
 * server.mjs and the Next routes share it.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { allowedForRestricted, normalizeAddress } from "./manager.mjs";

const KEY = Symbol.for("stranger-agents.browser.remote");
/** @type {{ tabs: Map<string, RemoteTab>, targets: Map<string, string>, nextConn: number }} */
const store = (globalThis[KEY] ??= { tabs: new Map(), targets: new Map(), lastView: new Map(), nextConn: 1, loaded: false });

// Which shared tab each profile drives, and what each user last viewed, survive restarts;
// tab keys are stable per user and Chrome tab, so a reconnecting extension picks up where it left off.
const STATE_FILE = join(process.env.DATA_DIR || ".data", "browser-state.json");
function loadState() {
  if (store.loaded) return;
  store.loaded = true;
  try {
    const d = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    for (const [k, v] of Object.entries(d.targets || {})) store.targets.set(k, String(v));
    for (const [k, v] of Object.entries(d.lastView || {})) store.lastView.set(k, v);
  } catch { /* first run */ }
}
function saveState() {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ targets: Object.fromEntries(store.targets), lastView: Object.fromEntries(store.lastView) }), { mode: 0o600 });
  } catch { /* best effort */ }
}
loadState();

const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const CDP_TIMEOUT_MS = 20_000;

/** Roles worth listing in a snapshot; everything else only contributes its children. */
const SNAPSHOT_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "tab", "menuitem",
  "menuitemcheckbox", "menuitemradio", "option", "slider", "spinbutton", "listbox", "menu", "menubar", "tablist",
  "heading", "img", "image", "navigation", "main", "banner", "contentinfo", "form", "dialog", "alertdialog", "alert",
  "search", "complementary", "region", "list", "listitem", "table", "row", "cell", "columnheader", "rowheader",
  "StaticText", "paragraph",
]);
/** Roles a ref is handed out for (things an agent acts on). */
const ACTIONABLE = new Set(["button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "slider", "spinbutton", "listbox"]);

/** Windows virtual key codes for non-printing keys; CDP needs them for keydown to act. */
const KEY_CODES = {
  Enter: 13, Tab: 9, Backspace: 8, Escape: 27, Delete: 46, Insert: 45, Home: 36, End: 35, PageUp: 33, PageDown: 34,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Shift: 16, Control: 17, Alt: 18, Meta: 91, " ": 32,
  F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
};
const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** One extension connection; it may share several tabs. */
export class ExtensionConnection {
  constructor({ userId, email, send, keyId = null, label = "Browser", closeSocket = () => {} }) {
    this.keyId = keyId;
    this.label = label;
    this.closeSocket = closeSocket;
    this.id = store.nextConn++;
    this.userId = userId;
    this.email = email;
    this.send = send;
    this.nextCall = 1;
    /** @type {Map<number, { resolve: (v: unknown) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
    this.pending = new Map();
    /** @type {Map<number, RemoteTab>} chrome tab id → tab */
    this.tabs = new Map();
    (store.conns ??= new Set()).add(this);
  }

  call(tabId, method, params = {}) {
    const id = this.nextCall++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out in the shared tab.`)); }, CDP_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ type: "cdp", id, tabId, method, params });
    });
  }

  /** Apply one message from the extension. */
  handle(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "cdp-result") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(String(msg.error).slice(0, 300)));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (msg.type === "tabs" && Array.isArray(msg.tabs)) {
      const seen = new Set();
      for (const t of msg.tabs.slice(0, 20)) {
        const tabId = Number(t.id);
        if (!Number.isInteger(tabId)) continue;
        seen.add(tabId);
        let tab = this.tabs.get(tabId);
        if (!tab) {
          tab = new RemoteTab(this, tabId);
          // Same Chrome tab arriving on a new connection: the old entry is stale.
          const prev = store.tabs.get(tab.key);
          if (prev && prev.conn !== this) { prev.conn.tabs.delete(prev.tabId); prev.gone(); }
          this.tabs.set(tabId, tab);
          store.tabs.set(tab.key, tab);
          void tab.init();
        }
        tab.url = String(t.url || tab.url || "");
        tab.title = String(t.title || tab.title || "");
        tab.broadcastState();
      }
      for (const [tabId, tab] of this.tabs) if (!seen.has(tabId)) this.dropTab(tabId, tab);
      return;
    }
    if (msg.type === "cdp-event") {
      this.tabs.get(Number(msg.tabId))?.onEvent(String(msg.method), msg.params || {});
    }
  }

  dropTab(tabId, tab) {
    this.tabs.delete(tabId);
    // A reconnect can register the same tab before the old socket's close arrives.
    if (store.tabs.get(tab.key) === tab) store.tabs.delete(tab.key);
    tab.gone();
  }

  close() {
    store.conns?.delete(this);
    for (const [tabId, tab] of this.tabs) this.dropTab(tabId, tab);
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("The extension disconnected.")); }
    this.pending.clear();
  }
}

class RemoteTab {
  constructor(conn, tabId) {
    this.conn = conn;
    this.tabId = tabId;
    this.key = `mine-${conn.userId}-${tabId}`;
    this.url = "";
    this.title = "";
    this.remote = true;
    this.restricted = false;
    this.viewport = { width: 1280, height: 800 };
    this.canGoBack = false;
    this.canGoForward = false;
    this.viewers = new Set();
    this.userControl = false;
    this.log = [];
    /** CDP modifier bits held by the viewer's keyboard. */
    this.modifiers = 0;
    this.buttons = 0;
    this.closed = false;
    /** ref (e12) → backend DOM node id, from the latest snapshot. */
    this.refs = new Map();
    this.userOrigins = new Set();
  }

  get userId() { return this.conn.userId; }

  cdp(method, params) {
    if (this.closed) return Promise.reject(new Error("That tab is no longer shared."));
    return this.conn.call(this.tabId, method, params);
  }

  async init() {
    await this.cdp("Page.enable").catch(() => {});
    await this.refresh();
  }

  /** Re-read URL, title, size and history from the page. */
  async refresh() {
    const r = await this.cdp("Runtime.evaluate", { expression: "[location.href, document.title, innerWidth, innerHeight]", returnByValue: true }).catch(() => null);
    const v = r?.result?.value;
    if (Array.isArray(v)) {
      this.url = String(v[0] || this.url);
      this.title = String(v[1] || "");
      const width = Math.round(Number(v[2]) || 0), height = Math.round(Number(v[3]) || 0);
      if (width > 0 && height > 0 && (width !== this.viewport.width || height !== this.viewport.height)) {
        this.viewport = { width, height };
        if (this.viewers.size) { await this.stopScreencast(); await this.startScreencast(); }
      }
    }
    const h = await this.cdp("Page.getNavigationHistory").catch(() => null);
    if (h) { this.canGoBack = h.currentIndex > 0; this.canGoForward = h.currentIndex < h.entries.length - 1; this.history = h; }
    this.broadcastState();
  }

  onEvent(method, params) {
    if (method === "Page.screencastFrame") {
      void this.cdp("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
      const buf = Buffer.from(String(params.data || ""), "base64");
      for (const v of this.viewers) if (v.buffered() < MAX_BUFFERED_BYTES) v.sendFrame(buf);
      return;
    }
    if (method === "Page.frameNavigated" && !params.frame?.parentId) {
      this.url = params.frame?.url || this.url;
      this.refs.clear();
      this.broadcastState();
      return;
    }
    if (method === "Page.loadEventFired" || method === "Page.navigatedWithinDocument") void this.refresh();
  }

  gone() {
    this.closed = true;
    for (const v of this.viewers) { v.sendJson({ type: "error", message: "That tab stopped being shared." }); v.close?.(); }
    this.viewers.clear();
  }

  async startScreencast() {
    await this.cdp("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: this.viewport.width * 2, maxHeight: this.viewport.height * 2 }).catch(() => {});
  }

  async stopScreencast() { await this.cdp("Page.stopScreencast").catch(() => {}); }

  async state() {
    return {
      type: "state", running: !this.closed, url: this.url, title: this.title, canGoBack: this.canGoBack, canGoForward: this.canGoForward,
      viewport: this.viewport, device: "mine", tabs: [{ id: 1, url: this.url, title: this.title, active: true }], restricted: false, remote: true,
    };
  }

  broadcastState() {
    if (!this.viewers.size) return;
    void this.state().then((s) => { for (const v of this.viewers) v.sendJson(s); });
  }

  broadcast(msg) { for (const v of this.viewers) v.sendJson(msg); }

  async addViewer(viewer) {
    this.viewers.add(viewer);
    if (this.viewers.size === 1) await this.startScreencast();
    viewer.sendJson(await this.state());
    viewer.sendJson({ type: "agent-log", entries: this.log, userControl: this.userControl });
  }

  async removeViewer(viewer) {
    this.viewers.delete(viewer);
    if (!this.viewers.size) await this.stopScreencast();
  }

  async sendKey(type, key) {
    const bit = MODIFIER_BITS[key];
    if (bit) this.modifiers = type === "keyDown" ? this.modifiers | bit : this.modifiers & ~bit;
    const printable = [...key].length === 1;
    // Text only on keydown without Ctrl/Alt/Meta, so shortcuts don't also type a letter.
    const typed = key === "Enter" ? "\r" : printable ? key : undefined;
    const text = type === "keyDown" && typed && !(this.modifiers & 7) ? typed : undefined;
    const code = KEY_CODES[key] ?? (printable ? key.toUpperCase().charCodeAt(0) : 0);
    await this.cdp("Input.dispatchKeyEvent", {
      type: text ? "keyDown" : type === "keyDown" ? "rawKeyDown" : "keyUp",
      key, text, unmodifiedText: text, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: this.modifiers,
    }).catch(() => {});
  }

  /** Apply one input/navigation message from a viewer (same protocol as BrowserSession.handle). */
  async handle(msg) {
    if (!msg || typeof msg !== "object" || this.closed) return;
    switch (msg.type) {
      case "navigate": {
        const url = normalizeAddress(msg.url);
        if (/^https?:/i.test(url) && !(await allowedForRestricted(url))) { try { this.userOrigins.add(new URL(url).origin); } catch { /* not a URL */ } }
        void this.cdp("Page.navigate", { url }).catch((err) => this.broadcast({ type: "error", message: err.message }));
        return;
      }
      case "back":
      case "forward": {
        const h = this.history ?? await this.cdp("Page.getNavigationHistory").catch(() => null);
        const entry = h?.entries?.[h.currentIndex + (msg.type === "back" ? -1 : 1)];
        if (entry) void this.cdp("Page.navigateToHistoryEntry", { entryId: entry.id }).catch(() => {});
        return;
      }
      case "reload": void this.cdp("Page.reload").catch(() => {}); return;
      case "mouse": {
        const x = Number(msg.x), y = Number(msg.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        const button = msg.button === "right" || msg.button === "middle" ? msg.button : "left";
        const bit = button === "right" ? 2 : button === "middle" ? 4 : 1;
        if (msg.action === "down") this.buttons |= bit;
        if (msg.action === "up") this.buttons &= ~bit;
        const type = msg.action === "down" ? "mousePressed" : msg.action === "up" ? "mouseReleased" : "mouseMoved";
        void this.cdp("Input.dispatchMouseEvent", {
          type, x, y,
          button: type === "mouseMoved" ? (this.buttons & 1 ? "left" : this.buttons & 2 ? "right" : this.buttons & 4 ? "middle" : "none") : button,
          buttons: this.buttons,
          clickCount: type === "mouseMoved" ? 0 : Math.min(3, Math.max(1, Number(msg.clickCount) || 1)),
          modifiers: Number(msg.modifiers) & 15,
        }).catch(() => {});
        return;
      }
      case "wheel":
        void this.cdp("Input.dispatchMouseEvent", {
          type: "mouseWheel", x: Number(msg.x) || 0, y: Number(msg.y) || 0,
          deltaX: Math.max(-2000, Math.min(2000, Number(msg.dx) || 0)), deltaY: Math.max(-2000, Math.min(2000, Number(msg.dy) || 0)),
          modifiers: Number(msg.modifiers) & 15,
        }).catch(() => {});
        return;
      case "key":
        if (typeof msg.key === "string" && msg.key.length <= 32) await this.sendKey(msg.action === "down" ? "keyDown" : "keyUp", msg.key);
        return;
      case "release-keys":
        for (const k of Object.keys(MODIFIER_BITS)) if (this.modifiers & MODIFIER_BITS[k]) await this.sendKey("keyUp", k);
        return;
      case "text":
        if (typeof msg.text === "string") await this.cdp("Input.insertText", { text: msg.text.slice(0, 20_000) }).catch(() => {});
        return;
      case "copy": {
        const r = await this.cdp("Runtime.evaluate", { expression: "String(getSelection())", returnByValue: true }).catch(() => null);
        const text = String(r?.result?.value || "");
        if (text) this.broadcast({ type: "clipboard", text: text.slice(0, 100_000) });
        return;
      }
      case "takeover": this.userControl = true; this.broadcast({ type: "control", userControl: true }); return;
      case "handback": this.userControl = false; this.broadcast({ type: "control", userControl: false }); return;
      default: // resize, device and tabs belong to the user's own window.
    }
  }

  // ─── Agent actions ───

  note(action, detail, extra = {}) {
    const entry = { action, detail: String(detail ?? "").slice(0, 200), at: Date.now(), ...extra };
    this.log.push(entry);
    if (this.log.length > 50) this.log.shift();
    this.broadcast({ type: "agent", entry });
  }

  guard() {
    if (this.closed) throw new Error("That tab is no longer shared from the user's Chrome.");
    if (this.userControl) throw new Error("The user has taken over the browser. Wait for them to hand it back, or ask them in chat.");
  }

  /** Wait for the page to finish loading and stop changing, briefly. */
  async settle() {
    for (let i = 0; i < 20; i++) {
      const r = await this.cdp("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }).catch(() => null);
      if (r?.result?.value === "complete") break;
      await new Promise((res) => setTimeout(res, 250));
    }
    await new Promise((res) => setTimeout(res, 400));
    await this.refresh();
    return "settled";
  }

  async act(fn) {
    this.guard();
    const result = await fn();
    const settled = await this.settle();
    return { ...result, settled, url: this.url, title: this.title };
  }

  async agentSnapshot({ maxChars = 16_000 } = {}) {
    this.guard();
    const { nodes = [] } = await this.cdp("Accessibility.getFullAXTree");
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    this.refs.clear();
    let next = 1;
    const lines = [];
    const walk = (node, depth) => {
      if (!node || lines.length > 4000) return;
      const role = node.role?.value || "";
      const name = String(node.name?.value || "").replace(/\s+/g, " ").trim();
      let shown = !node.ignored && SNAPSHOT_ROLES.has(role) && !(role === "StaticText" && name.length < 2) && !(["region", "img", "image", "list", "listitem", "row", "cell", "paragraph"].includes(role) && !name && role !== "list");
      if (shown) {
        let line = `${"  ".repeat(depth)}- ${role === "StaticText" ? "text" : role}${name ? ` "${name.length > 120 ? `${name.slice(0, 117)}…` : name}"` : ""}`;
        if (role === "heading") { const lvl = node.properties?.find((p) => p.name === "level")?.value?.value; if (lvl) line += ` [level=${lvl}]`; }
        const checked = node.properties?.find((p) => p.name === "checked")?.value?.value;
        if (checked !== undefined) line += ` [checked=${checked}]`;
        if (ACTIONABLE.has(role) && node.backendDOMNodeId) {
          const ref = `e${next++}`;
          this.refs.set(ref, node.backendDOMNodeId);
          line += ` [ref=${ref}]`;
        }
        lines.push(line);
      }
      for (const c of node.childIds || []) walk(byId.get(c), shown ? depth + 1 : depth);
    };
    walk(nodes.find((n) => !n.parentId) ?? nodes[0], 0);
    let snap = lines.join("\n");
    const truncated = snap.length > maxChars;
    if (truncated) snap = `${snap.slice(0, maxChars)}\n… (snapshot cut at ${maxChars} chars; scroll or navigate to see more)`;
    this.note("snapshot", this.url);
    return { url: this.url, title: this.title, tabs: [{ id: 1, url: this.url, title: this.title, active: true }], snapshot: snap, truncated };
  }

  async agentScreenshot() {
    this.guard();
    const r = await this.cdp("Page.captureScreenshot", { format: "jpeg", quality: 60 });
    this.note("screenshot", this.url);
    return { url: this.url, title: this.title, base64: r.data, mediaType: "image/jpeg" };
  }

  /** The node a target names: a ref from the latest snapshot, or a role/name or text match. */
  async node(target) {
    if (target.ref) {
      const id = this.refs.get(target.ref);
      if (!id) throw new Error(`Element ${target.ref} isn't in the latest snapshot. Take a new snapshot and use a current ref.`);
      return id;
    }
    const { nodes = [] } = await this.cdp("Accessibility.getFullAXTree");
    const want = String(target.name || target.text || "").toLowerCase();
    const hit = nodes.find((n) => !n.ignored && n.backendDOMNodeId
      && (!target.role || n.role?.value === target.role)
      && (target.role ? String(n.name?.value || "").toLowerCase() === want : String(n.name?.value || "").toLowerCase().includes(want)));
    if (!hit) throw new Error("No element matches. Take a snapshot and use a ref.");
    return hit.backendDOMNodeId;
  }

  describe(target) {
    return target.ref ? `[${target.ref}]` : target.role ? `${target.role} "${target.name}"` : target.text ? `"${target.text}"` : "";
  }

  async center(backendNodeId) {
    await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => {});
    const { quads = [] } = await this.cdp("DOM.getContentQuads", { backendNodeId });
    const q = quads[0];
    if (!q) throw new Error("That element isn't visible. It may be hidden or collapsed.");
    return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
  }

  async clickAt({ x, y }) {
    this.broadcast({ type: "agent-pointer", x, y });
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  }

  async agentClick(target) {
    this.note("click", this.describe(target));
    return this.act(async () => {
      await this.clickAt(await this.center(await this.node(target)));
      return { clicked: this.describe(target) };
    });
  }

  async agentType(target, text, { clear = false, submit = false } = {}) {
    this.note("type", `${this.describe(target)}${clear ? " (cleared)" : ""}${submit ? " + Enter" : ""}`);
    return this.act(async () => {
      const backendNodeId = await this.node(target);
      await this.clickAt(await this.center(backendNodeId));
      const { object } = await this.cdp("DOM.resolveNode", { backendNodeId });
      if (clear && object?.objectId) {
        await this.cdp("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(){ if ('value' in this) { this.value = ''; this.dispatchEvent(new Event('input', { bubbles: true })); } else if (this.isContentEditable) this.textContent = ''; }" }).catch(() => {});
      }
      await this.cdp("Input.insertText", { text: String(text) });
      let fieldText = null;
      if (object?.objectId) {
        const r = await this.cdp("Runtime.callFunctionOn", { objectId: object.objectId, returnByValue: true, functionDeclaration: "function(){ const v = 'value' in this && typeof this.value === 'string' ? this.value : this.innerText || this.textContent || ''; return v.length > 400 ? '…' + v.slice(-400) : v; }" }).catch(() => null);
        fieldText = r?.result?.value ?? null;
      }
      if (submit) { await this.sendKey("keyDown", "Enter"); await this.sendKey("keyUp", "Enter"); }
      return { typed: String(text).length, ...(fieldText !== null ? { fieldText } : {}) };
    });
  }

  async agentPress(key) {
    this.note("press", key);
    return this.act(async () => {
      // "Control+a" style chords: hold the modifiers, tap the last key.
      const parts = String(key).split("+").map((p) => (p === "ControlOrMeta" ? "Control" : p));
      const main = parts.pop();
      for (const m of parts) await this.sendKey("keyDown", m);
      await this.sendKey("keyDown", main);
      await this.sendKey("keyUp", main);
      for (const m of parts.reverse()) await this.sendKey("keyUp", m);
      return { pressed: key };
    });
  }

  async agentScroll(direction = "down", amount = 0.8) {
    this.note("scroll", direction);
    return this.act(async () => {
      const dy = (direction === "up" ? -1 : 1) * Math.round(this.viewport.height * Math.min(3, Math.max(0.1, amount)));
      await this.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: this.viewport.width / 2, y: this.viewport.height / 2, deltaX: 0, deltaY: dy });
      return { scrolled: direction };
    });
  }

  async agentGoto(rawUrl) {
    const url = normalizeAddress(rawUrl);
    let origin = "";
    try { origin = new URL(url).origin; } catch { /* not a URL */ }
    if (!(await allowedForRestricted(url)) && !this.userOrigins.has(origin)) {
      throw new Error("The agent can't open private, internal, or local addresses the user hasn't opened. Ask the user to open it once from the Browser view's address bar.");
    }
    this.note("goto", url);
    return this.act(async () => { await this.cdp("Page.navigate", { url }); return {}; });
  }

  async agentTabs(action = "list") {
    this.guard();
    if (action !== "list") throw new Error("This is a single tab shared from the user's own Chrome. Ask the user to share another tab, or switch the Browser view back to the server browser for tabs.");
    return { tabs: [{ id: 1, url: this.url, title: this.title, active: true }] };
  }

  requestHuman(reason) {
    this.note("needs you", reason, { needsHuman: true });
    this.broadcast({ type: "needs-human", reason: String(reason).slice(0, 300) });
    return { requested: true };
  }
}

/** Remember which browser a user last opened in a Browser view, so outside agents (MCP) follow it. */
export function noteView(userId, profile = "default", remoteKey = null) {
  store.lastView.set(String(userId), { profile, remote: remoteKey, at: Date.now() });
  saveState();
}

/** What the user last looked at in a Browser view: { profile, remote, at } or null. */
export function lastView(userId) {
  return store.lastView.get(String(userId)) ?? null;
}

/** Live extension connections, for the connected-browsers list. */
export function listConnections(userId) {
  const out = new Map();
  for (const t of store.tabs.values()) if (t.userId === userId && !t.closed) out.set(t.conn, (out.get(t.conn) || 0) + 1);
  for (const c of store.conns ?? []) if (c.userId === userId && !out.has(c)) out.set(c, 0);
  return [...out].map(([c, tabs]) => ({ keyId: c.keyId, label: c.label, tabs }));
}

/** Drop every live connection that paired with this key (after it's revoked). */
export function disconnectKey(userId, keyId) {
  for (const c of [...(store.conns ?? [])]) if (c.userId === userId && c.keyId === keyId) { c.close(); c.closeSocket(); }
}

/** Shared tabs for a user, for the Browser view's source menu. */
export function listRemoteTabs(userId) {
  return [...store.tabs.values()].filter((t) => t.userId === userId && !t.closed).map((t) => ({ key: t.key, url: t.url, title: t.title }));
}

/** A shared tab by key, only if it belongs to this user. */
export function getRemoteTab(userId, key) {
  const t = store.tabs.get(String(key));
  return t && t.userId === userId && !t.closed ? t : null;
}

/** The shared tab the agent drives for this user/profile, or null for the server browser. */
export function getAgentTarget(userId, profile = "default") {
  const key = store.targets.get(`${userId}:${profile}`);
  return key ? getRemoteTab(userId, key) : null;
}

export function setAgentTarget(userId, profile = "default", key = null) {
  const k = `${userId}:${profile}`;
  if (key && getRemoteTab(userId, key)) store.targets.set(k, key);
  else store.targets.delete(k);
  saveState();
}
