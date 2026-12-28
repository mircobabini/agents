/**
 * Shared server-side browsers (feature `browser`). One persistent Chromium
 * profile per user; every viewer of that profile sees the same tabs through a
 * CDP screencast and can drive it, and agent tools act on the same pages.
 *
 * Plain JS so server.mjs (WebSocket stream) and Next routes (agent tools) can
 * both import it. Sessions live on globalThis so the two module copies share
 * them inside the one server process.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import net from "node:net";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { browserDenyList, startEgressProxy } from "./egress-proxy.mjs";
import { inDenyList, isBlocked } from "../../worker/jail/egress-proxy.mjs";

const SESSIONS_KEY = Symbol.for("stranger-agents.browser.sessions");
/** @type {Map<string, BrowserSession>} */
const sessions = (globalThis[SESSIONS_KEY] ??= new Map());

const IDLE_MS = 15 * 60 * 1000;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const FRAME_SCALE = 2;
/** Running browsers per server process; each is a full Chromium. */
const MAX_SESSIONS = Math.max(1, Number(process.env.BROWSER_MAX_SESSIONS) || 6);
/** Fixed device sizes for the view's device switch; "fit" follows the panel size. */
const DEVICES = {
  desktop: { width: 1440, height: 900, mobile: false },
  tablet: { width: 820, height: 1180, mobile: true },
  phone: { width: 390, height: 844, mobile: true },
};
const CURSORS = new Set(["default", "pointer", "text", "vertical-text", "move", "grab", "grabbing", "not-allowed", "wait", "progress", "help", "crosshair", "cell", "copy", "alias", "zoom-in", "zoom-out", "col-resize", "row-resize", "ew-resize", "ns-resize", "nesw-resize", "nwse-resize", "n-resize", "s-resize", "e-resize", "w-resize", "ne-resize", "nw-resize", "se-resize", "sw-resize", "context-menu", "none"]);

// Runs in every frame: reports the CSS cursor under the pointer, since the screencast doesn't carry it.
const CURSOR_SCRIPT = `(() => {
  if (window.__agentsCursorWatch) return;
  window.__agentsCursorWatch = true;
  let last = "";
  const editable = (el) => el && (el.isContentEditable || el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden)$/i.test(el.type || "")));
  document.addEventListener("mousemove", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    let c = getComputedStyle(el).cursor || "auto";
    if (c.includes("url(")) c = c.split(",").pop().trim();
    if (c === "auto") c = editable(el) ? "text" : "default";
    if (c !== last) { last = c; try { window.__agentsCursor(c); } catch {} }
  }, { capture: true, passive: true });
})();`;

// ─── Network guard for non-admin profiles ───

const BLOCKED_SUFFIXES = [".localhost", ".local", ".lan", ".internal", ".home.arpa", ".ts.net"];
const dnsCache = new Map();

// This host's own addresses (and BROWSER_EGRESS_DENY), on top of every non-public range.
let hostDeny = null;
/** True for any address the browser must not reach for restricted profiles: non-public, or this host. */
export function isPrivateAddress(ip) {
  hostDeny ??= browserDenyList();
  const bare = String(ip).replace(/^\[|\]$/g, "");
  return isBlocked(bare) || inDenyList(bare, hostDeny);
}

/** Whether a restricted profile may load this URL. */
export async function allowedForRestricted(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { return false; }
  if (url.protocol === "about:" || url.protocol === "data:" || url.protocol === "blob:") return true;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host)) return !isPrivateAddress(host);
  if (host === "localhost" || !host.includes(".") || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return false;
  const cached = dnsCache.get(host);
  if (cached && cached.until > Date.now()) return cached.ok;
  let ok = false;
  try {
    const addrs = await lookup(host, { all: true });
    ok = addrs.length > 0 && addrs.every((a) => !isPrivateAddress(a.address));
  } catch { ok = false; }
  dnsCache.set(host, { ok, until: Date.now() + 60_000 });
  return ok;
}

/** Address-bar text to a URL: keeps schemes, adds https:// to hosts, searches anything else. */
export function normalizeAddress(input) {
  const text = String(input || "").trim();
  if (!text) return "about:blank";
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^\s/]+:\d+/.test(text)) return text;
  if (!/\s/.test(text) && (/^[^\s/]+\.[^\s/]+/.test(text) || /^localhost(:\d+)?(\/|$)/.test(text) || /^[^\s/]+:\d+/.test(text))) {
    return `${/^(localhost|127\.|\[::1\])/.test(text) ? "http" : "https"}://${text}`;
  }
  return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

// ─── Virtual display ───

/** Xvfb on Linux unless BROWSER_HEADED=0; null means run headless. */
function xvfbPath() {
  if (process.platform !== "linux" || process.env.BROWSER_HEADED === "0") return null;
  return ["/usr/bin/Xvfb", "/usr/local/bin/Xvfb"].find((p) => existsSync(p)) ?? null;
}

/** An Xauthority file with one wildcard cookie, so only processes that can read it reach the display. */
function writeXauthority(file, cookie) {
  const field = (buf) => { const len = Buffer.alloc(2); len.writeUInt16BE(buf.length); return Buffer.concat([len, buf]); };
  const family = Buffer.from([0xff, 0xff]);
  writeFileSync(file, Buffer.concat([family, field(Buffer.alloc(0)), field(Buffer.alloc(0)), field(Buffer.from("MIT-MAGIC-COOKIE-1")), field(cookie)]), { mode: 0o600 });
}

/**
 * Start a private Xvfb display for one browser. Real (headed) Chromium passes bot
 * checks like Cloudflare Turnstile that headless mode fails. -terminate makes it
 * exit once Chromium disconnects, so a crashed server doesn't leak displays.
 */
async function startDisplay(dir) {
  const bin = xvfbPath();
  if (!bin) return null;
  const auth = join(dir, ".Xauthority");
  writeXauthority(auth, randomBytes(16));
  const proc = spawn(bin, ["-displayfd", "3", "-screen", "0", "3840x2880x24", "-nolisten", "tcp", "-auth", auth, "-terminate", "-nocursor"], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
  const display = await new Promise((resolve) => {
    let out = "";
    const timer = setTimeout(() => resolve(null), 5000);
    proc.stdio[3].on("data", (d) => { out += d; if (out.includes("\n")) { clearTimeout(timer); resolve(out.trim()); } });
    proc.on("exit", () => { clearTimeout(timer); resolve(null); });
    proc.on("error", () => { clearTimeout(timer); resolve(null); });
  });
  if (!display) { proc.kill(); return null; }
  return { env: { DISPLAY: `:${display}`, XAUTHORITY: auth }, stop: () => { if (proc.exitCode === null) proc.kill(); } };
}

// ─── Sessions ───

let nextPageId = 1;

/** URLs in agent results, capped so data: pages don't flood the context. */
function shortUrl(url) {
  // Long opaque query values (reset links, session tokens) are redacted; short ones like ?q= stay.
  let out = url;
  try {
    const u = new URL(url);
    let changed = false;
    for (const [k, v] of u.searchParams) if (v.length >= 20 && /^[A-Za-z0-9._~+/=%-]+$/.test(v)) { u.searchParams.set(k, "…"); changed = true; }
    if (u.hash.length > 20) { u.hash = "#…"; changed = true; }
    if (changed) out = u.toString();
  } catch { /* not a URL */ }
  return out.length > 300 ? `${out.slice(0, 280)}… (${out.length} chars)` : out;
}

class BrowserSession {
  constructor(key, dir, restricted) {
    this.key = key;
    this.dir = dir;
    this.restricted = restricted;
    this.context = null;
    this.starting = null;
    /** @type {Map<import("playwright-core").Page, number>} */
    this.pageIds = new Map();
    this.active = null;
    this.cdp = null;
    this.viewport = { ...DEFAULT_VIEWPORT };
    /** "fit" follows the viewer's panel; desktop/tablet/phone are fixed sizes. */
    this.device = "fit";
    /** The panel size, kept so switching back to "fit" restores it. */
    this.fitViewport = { ...DEFAULT_VIEWPORT };
    /** Private (loopback/LAN) origins the user opened from the address bar; the agent may use these too. */
    this.userOrigins = new Set();
    /** The Xvfb display a headed browser runs on. */
    this.display = null;
    /** Device pixel ratio pages render at; frames are this many px per CSS px. */
    this.scale = FRAME_SCALE;
    /** Serializes tab switches so two can't race over the CDP session. */
    this.activating = Promise.resolve();
    this.cursor = "default";
    /** Mouse buttons held down (CDP bitmask), so drags carry them on moves. */
    this.buttons = 0;
    /** The user took the wheel: agent actions refuse until they hand back. */
    this.userControl = false;
    /** Recent agent actions, newest last, shown in the view's action log. */
    this.log = [];
    /** @type {Set<{ sendJson: (m: object) => void, sendFrame: (b: Buffer) => void, buffered: () => number }>} */
    this.viewers = new Set();
    this.lastUse = Date.now();
    /** Browser version info for building per-device user agents. */
    this.baseUa = null;
    /** Set when a role change replaced this session; it must never start again. */
    this.evicted = false;
  }

  touch() { this.lastUse = Date.now(); }

  async start() {
    if (this.context) return;
    if (!this.starting) {
      this.starting = (async () => {
        if (this.evicted) throw new Error("This browser session was replaced. Reconnect.");
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const proxyPort = this.restricted ? await startEgressProxy() : null;
        this.display = await startDisplay(this.dir);
        const context = await chromium.launchPersistentContext(this.dir, {
          headless: !this.display,
          ...(this.display ? { env: { ...process.env, ...this.display.env } } : {}),
          // Full Chromium in new headless mode (not the headless shell), without the automation
          // switch, so navigator.webdriver is false and UA client hints look like a normal browser.
          channel: "chromium",
          ignoreDefaultArgs: ["--enable-automation"],
          // Renderers load arbitrary pages next to the app's DB and secrets, so keep Chromium's sandbox.
          // Hosts that block unprivileged user namespaces need an AppArmor profile (docs/browser.md).
          chromiumSandbox: process.env.BROWSER_NO_SANDBOX !== "1",
          acceptDownloads: !this.restricted,
          // Viewport and device scale are set over CDP per page (see applyMetrics), so frames match the viewer's DPR.
          viewport: null,
          // Headless screencasts capture at the browser's scale factor, not the emulated one;
          // 2x keeps text sharp on HiDPI screens and downsamples cleanly on 1x ones.
          args: [
            "--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage",
            // Headed: one big window, never throttled for being "hidden" behind another.
            ...(this.display ? ["--window-position=0,0", "--window-size=1920,1400", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"] : []),
            `--force-device-scale-factor=${FRAME_SCALE}`, "--disable-blink-features=AutomationControlled",
            // Restricted profiles send everything through the filtering proxy, loopback included.
            ...(proxyPort ? [`--proxy-server=http://127.0.0.1:${proxyPort}`, "--proxy-bypass-list=<-loopback>", "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] : []),
          ],
        });
        this.context = context;
        context.on("close", () => { this.display?.stop(); this.display = null; });
        await context.exposeBinding("__agentsCursor", ({ page }, cursor) => {
          if (page !== this.active || typeof cursor !== "string") return;
          const c = CURSORS.has(cursor) ? cursor : "default";
          if (c === this.cursor) return;
          this.cursor = c;
          for (const v of this.viewers) v.sendJson({ type: "cursor", cursor: c });
        });
        await context.addInitScript(CURSOR_SCRIPT);
        if (this.restricted) {
          await context.route("**/*", async (route) => {
            if (await allowedForRestricted(route.request().url())) return route.continue();
            return route.abort("blockedbyclient");
          });
        }
        context.on("page", (page) => { this.adopt(page); void this.activate(page); });
        context.on("close", () => { this.context = null; this.cdp = null; this.active = null; this.pageIds.clear(); this.broadcastState(); });
        for (const p of context.pages()) this.adopt(p);
        const first = context.pages()[0] ?? (await context.newPage());
        await this.activate(first);
      })().catch((err) => { this.display?.stop(); this.display = null; throw err; }).finally(() => { this.starting = null; });
    }
    await this.starting;
  }

  adopt(page) {
    if (this.pageIds.has(page)) return;
    this.pageIds.set(page, nextPageId++);
    page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) this.broadcastState(); });
    page.on("load", () => this.broadcastState());
    page.on("close", () => {
      this.pageIds.delete(page);
      if (this.active === page) {
        const rest = [...this.pageIds.keys()];
        if (rest.length) void this.activate(rest[rest.length - 1]);
        else { this.active = null; this.cdp = null; this.broadcastState(); }
      } else this.broadcastState();
    });
  }

  activate(page) {
    this.activating = this.activating.then(() => this.doActivate(page)).catch(() => {});
    return this.activating;
  }

  async doActivate(page) {
    if (this.active === page && this.cdp) return;
    if (this.cdp) { try { await this.cdp.send("Page.stopScreencast"); await this.cdp.detach(); } catch { /* page gone */ } }
    this.active = page;
    this.cdp = null;
    try {
      const cdp = await this.context.newCDPSession(page);
      this.cdp = cdp;
      await this.applyMetrics();
      // Headed windows only paint the foreground tab, and the screencast follows this one.
      await page.bringToFront().catch(() => {});
      await this.applyUserAgent();
      cdp.on("Page.screencastFrame", ({ data, sessionId }) => {
        cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
        const buf = Buffer.from(data, "base64");
        for (const v of this.viewers) if (v.buffered() < MAX_BUFFERED_BYTES) v.sendFrame(buf);
      });
      if (this.viewers.size) await this.startScreencast();
    } catch { /* page closed while switching */ }
    this.broadcastState();
  }

  get mobile() { return !!DEVICES[this.device]?.mobile; }

  async applyMetrics() {
    if (!this.cdp) return;
    await this.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: this.viewport.width,
      height: this.viewport.height,
      deviceScaleFactor: this.scale,
      mobile: this.mobile,
    }).catch(() => {});
    // Phone and tablet get touch: mouse input arrives as taps and swipes.
    await this.cdp.send("Emulation.setTouchEmulationEnabled", { enabled: this.mobile, maxTouchPoints: this.mobile ? 5 : 1 }).catch(() => {});
    await this.cdp.send("Emulation.setEmitTouchEventsForMouse", { enabled: this.mobile, configuration: "mobile" }).catch(() => {});
  }

  /**
   * The user agent for the current device. Headless Chromium says "HeadlessChrome",
   * which many sites block; phone and tablet send Android Chrome's so sites serve
   * their mobile layout. Client hints ride along so navigator.userAgentData matches.
   */
  async applyUserAgent() {
    if (!this.cdp) return;
    if (!this.baseUa) {
      const v = await this.cdp.send("Browser.getVersion").catch(() => null);
      this.baseUa = { ua: (v?.userAgent || "").replace("HeadlessChrome", "Chrome"), full: /\/(\d+\.\d+\.\d+\.\d+)/.exec(v?.product || "")?.[1] };
    }
    const { ua, full } = this.baseUa;
    if (!ua) return;
    const major = full?.split(".")[0];
    const phone = this.device === "phone";
    const userAgent = this.mobile && major
      ? `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 ${phone ? "Mobile " : ""}Safari/537.36`
      : ua;
    const userAgentMetadata = full ? {
      brands: [{ brand: "Not:A-Brand", version: "8" }, { brand: "Chromium", version: major }],
      fullVersionList: [{ brand: "Not:A-Brand", version: "8.0.0.0" }, { brand: "Chromium", version: full }],
      platform: this.mobile ? "Android" : "Linux", platformVersion: this.mobile ? "10.0.0" : "", architecture: this.mobile ? "" : "x86",
      model: this.mobile ? "K" : "", mobile: phone, bitness: this.mobile ? "" : "64",
    } : undefined;
    await this.cdp.send("Emulation.setUserAgentOverride", { userAgent, ...(userAgentMetadata ? { userAgentMetadata } : {}) }).catch(() => {});
  }

  async startScreencast() {
    if (!this.cdp) return;
    await this.cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: 75,
      maxWidth: Math.round(this.viewport.width * this.scale),
      maxHeight: Math.round(this.viewport.height * this.scale),
    }).catch(() => {});
  }

  async stopScreencast() {
    if (this.cdp) await this.cdp.send("Page.stopScreencast").catch(() => {});
  }

  async state() {
    const tabs = [];
    for (const [page, id] of this.pageIds) {
      tabs.push({ id, url: page.url(), title: await page.title().catch(() => ""), active: page === this.active });
    }
    let canGoBack = false, canGoForward = false;
    if (this.cdp) {
      const h = await this.cdp.send("Page.getNavigationHistory").catch(() => null);
      if (h) { canGoBack = h.currentIndex > 0; canGoForward = h.currentIndex < h.entries.length - 1; }
    }
    const active = tabs.find((t) => t.active);
    return { type: "state", running: !!this.context, url: active?.url ?? "", title: active?.title ?? "", canGoBack, canGoForward, viewport: this.viewport, device: this.device, tabs, restricted: this.restricted };
  }

  broadcastState() {
    if (!this.viewers.size) return;
    void this.state().then((s) => { for (const v of this.viewers) v.sendJson(s); }).catch(() => {});
  }

  async addViewer(viewer) {
    this.viewers.add(viewer);
    this.touch();
    try {
      await this.start();
    } catch (err) {
      this.viewers.delete(viewer);
      throw err;
    }
    if (this.viewers.size === 1) await this.startScreencast();
    viewer.sendJson(await this.state());
    viewer.sendJson({ type: "cursor", cursor: this.cursor });
    viewer.sendJson({ type: "agent-log", entries: this.log, userControl: this.userControl });
  }

  async removeViewer(viewer) {
    this.viewers.delete(viewer);
    this.touch();
    if (!this.viewers.size) await this.stopScreencast();
  }

  /** Apply one input/navigation message from a viewer. */
  async handle(msg) {
    this.touch();
    await this.start();
    const page = this.active;
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "navigate": {
        if (!page) return;
        const url = normalizeAddress(msg.url);
        if (this.restricted && !(await allowedForRestricted(url))) {
          for (const v of this.viewers) v.sendJson({ type: "error", message: "That address isn't reachable from this browser." });
          return;
        }
        // A local dev server the user opened themselves is fair game for the agent too.
        if (!this.restricted && /^https?:/i.test(url) && !(await allowedForRestricted(url))) {
          try { this.userOrigins.add(new URL(url).origin); } catch { /* not a URL */ }
        }
        // Not awaited: a slow page load must not hold up clicks and typing behind it.
        void page.goto(url, { waitUntil: "commit", timeout: 30_000 }).catch((err) => {
          for (const v of this.viewers) v.sendJson({ type: "error", message: String(err?.message || err).split("\n")[0] });
        });
        return;
      }
      case "back": if (page) void page.goBack({ waitUntil: "commit", timeout: 15_000 }).catch(() => {}); return;
      case "forward": if (page) void page.goForward({ waitUntil: "commit", timeout: 15_000 }).catch(() => {}); return;
      case "reload": if (page) void page.reload({ waitUntil: "commit", timeout: 30_000 }).catch(() => {}); return;
      case "mouse": {
        // Straight to CDP without waiting for Chrome's reply: one session keeps events in order.
        if (!this.cdp) return;
        const x = Number(msg.x), y = Number(msg.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        const button = msg.button === "right" || msg.button === "middle" ? msg.button : "left";
        const bit = button === "right" ? 2 : button === "middle" ? 4 : 1;
        if (msg.action === "down") this.buttons |= bit;
        // A release reports the button as no longer held.
        if (msg.action === "up") this.buttons &= ~bit;
        const type = msg.action === "down" ? "mousePressed" : msg.action === "up" ? "mouseReleased" : "mouseMoved";
        void this.cdp.send("Input.dispatchMouseEvent", {
          type, x, y,
          button: type === "mouseMoved" ? (this.buttons & 1 ? "left" : this.buttons & 2 ? "right" : this.buttons & 4 ? "middle" : "none") : button,
          buttons: this.buttons,
          clickCount: type === "mouseMoved" ? 0 : Math.min(3, Math.max(1, Number(msg.clickCount) || 1)),
          modifiers: Number(msg.modifiers) & 15,
        }).catch(() => {});
        return;
      }
      case "wheel": {
        if (!this.cdp) return;
        void this.cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: Number(msg.x) || 0,
          y: Number(msg.y) || 0,
          deltaX: Math.max(-2000, Math.min(2000, Number(msg.dx) || 0)),
          deltaY: Math.max(-2000, Math.min(2000, Number(msg.dy) || 0)),
          modifiers: Number(msg.modifiers) & 15,
        }).catch(() => {});
        return;
      }
      case "key": {
        if (!page || typeof msg.key !== "string" || msg.key.length > 32) return;
        // Characters outside the US layout (é, emoji) aren't key names; type them as text.
        if ([...msg.key].length === 1 && !/^[\x20-\x7e]$/.test(msg.key)) {
          if (msg.action === "down") await page.keyboard.insertText(msg.key).catch(() => {});
          return;
        }
        try {
          if (msg.action === "down") await page.keyboard.down(msg.key);
          else await page.keyboard.up(msg.key);
        } catch { /* not a key Playwright knows (Dead, Unidentified, media keys) */ }
        return;
      }
      case "release-keys":
        // The view lost focus or moved it to its own chrome; nothing should stay held in the page.
        if (page) for (const k of ["Shift", "Control", "Alt", "Meta"]) await page.keyboard.up(k).catch(() => {});
        return;
      case "takeover":
        this.userControl = true;
        this.broadcast({ type: "control", userControl: true });
        return;
      case "handback":
        this.userControl = false;
        this.broadcast({ type: "control", userControl: false });
        return;
      case "copy": {
        if (!page) return;
        // The selection in the page, or in a focused text field (getSelection skips those).
        const text = await page.evaluate(() => {
          const el = document.activeElement;
          if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA") && typeof el.selectionStart === "number") {
            return el.value.slice(el.selectionStart, el.selectionEnd ?? el.selectionStart);
          }
          return String(window.getSelection() ?? "");
        }).catch(() => "");
        if (text) for (const v of this.viewers) v.sendJson({ type: "clipboard", text: text.slice(0, 100_000) });
        return;
      }
      case "text":
        if (page && typeof msg.text === "string") await page.keyboard.insertText(msg.text.slice(0, 20_000)).catch(() => {});
        return;
      case "resize": {
        const width = Math.round(Math.max(320, Math.min(1920, Number(msg.width) || DEFAULT_VIEWPORT.width)));
        const height = Math.round(Math.max(240, Math.min(1400, Number(msg.height) || DEFAULT_VIEWPORT.height)));
        this.fitViewport = { width, height };
        if (this.device !== "fit") return;
        if (width === this.viewport.width && height === this.viewport.height) return;
        await this.setViewport({ width, height });
        return;
      }
      case "device": {
        const device = msg.device in DEVICES ? msg.device : "fit";
        if (device === this.device) return;
        const wasMobile = this.mobile;
        this.device = device;
        const d = DEVICES[device];
        await this.setViewport(d ? { width: d.width, height: d.height } : { ...this.fitViewport });
        await this.applyUserAgent();
        // Sites pick mobile or desktop layouts from the user agent at load time.
        if (page && wasMobile !== this.mobile && page.url() !== "about:blank") void page.reload({ waitUntil: "commit", timeout: 30_000 }).catch(() => {});
        return;
      }
      case "tab": {
        if (!this.context) return;
        if (msg.action === "new") {
          const url = msg.url ? normalizeAddress(msg.url) : null;
          if (url && this.restricted && !(await allowedForRestricted(url))) return;
          const p = await this.context.newPage();
          if (url) await p.goto(url, { waitUntil: "commit" }).catch(() => {});
          return;
        }
        const target = [...this.pageIds].find(([, id]) => id === Number(msg.id))?.[0];
        if (!target) return;
        if (msg.action === "select") await this.activate(target);
        if (msg.action === "close") await target.close().catch(() => {});
        return;
      }
      default:
    }
  }

  async setViewport(viewport) {
    this.viewport = viewport;
    if (this.active) {
      await this.applyMetrics();
      if (this.viewers.size) { await this.stopScreencast(); await this.startScreencast(); }
    }
    this.broadcastState();
  }

  broadcast(msg) {
    for (const v of this.viewers) v.sendJson(msg);
  }

  // ─── Agent actions (chat tools, MCP) ───

  /** Record an agent action for the view's log and "driving" indicator. */
  note(action, detail, extra = {}) {
    const entry = { action, detail: String(detail ?? "").slice(0, 200), at: Date.now(), ...extra };
    this.log.push(entry);
    if (this.log.length > 50) this.log.shift();
    this.broadcast({ type: "agent", entry });
  }

  async agentPage() {
    if (this.userControl) throw new Error("The user has taken over the browser. Wait for them to hand it back, or ask them in chat.");
    this.touch();
    await this.start();
    if (!this.active) throw new Error("No open tab.");
    return this.active;
  }

  /** Wait until the DOM stops changing (or `timeout` ms). */
  async settle(page, quietMs = 400, timeout = 5000) {
    return page.evaluate(([quiet, max]) => new Promise((resolve) => {
      let timer = null;
      const done = (v) => { obs.disconnect(); clearTimeout(timer); clearTimeout(cap); resolve(v); };
      const obs = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(() => done("settled"), quiet); });
      obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      timer = setTimeout(() => done("settled"), quiet);
      const cap = setTimeout(() => done("still changing"), max);
    }), [quietMs, timeout]).catch(() => "navigating");
  }

  /** Run an agent action, then report settle state, URL, and any tab it opened. */
  async act(fn) {
    const page = await this.agentPage();
    const before = new Set(this.pageIds.values());
    const result = await fn(page);
    await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
    const settled = await this.settle(this.active ?? page);
    const opened = [...this.pageIds].filter(([, id]) => !before.has(id)).map(([p, id]) => ({ id, url: p.url() }));
    const cur = this.active ?? page;
    return { ...result, settled, url: shortUrl(cur.url()), title: await cur.title().catch(() => ""), ...(opened.length ? { openedTabs: opened.map((t) => ({ ...t, url: shortUrl(t.url) })) } : {}) };
  }

  /** The locator for a target, failing loudly when a snapshot ref no longer exists. */
  async resolve(page, target) {
    const loc = this.locate(page, target);
    if (target.ref && (await loc.count().catch(() => 0)) === 0) {
      const err = new Error(`Element ${target.ref} isn't on the page anymore. Take a new snapshot and use a current ref.`);
      err.staleRef = true;
      throw err;
    }
    return loc;
  }

  locate(page, target) {
    if (target.ref) return page.locator(`aria-ref=${target.ref}`);
    if (target.role && target.name) return page.getByRole(target.role, { name: target.name, exact: true });
    if (target.text) return page.getByText(target.text, { exact: false }).first();
    if (target.selector) return page.locator(target.selector).first();
    throw new Error("Give a ref from the latest snapshot (preferred), role + name, text, or selector.");
  }

  describeTarget(target) {
    return target.ref ? `[${target.ref}]` : target.role ? `${target.role} "${target.name}"` : target.text ? `"${target.text}"` : target.selector || "";
  }

  /** Translate Playwright errors into ones an agent can act on. */
  agentError(err, target) {
    if (err?.staleRef) return err;
    const msg = String(err?.message || err);
    const intercept = msg.match(/(<[^\n]{1,200}?>)[^\n]{0,200}?intercepts pointer events/);
    if (intercept) return new Error(`Something is covering that element: ${intercept[1]}. Dismiss it (cookie banner, modal) and try again.`);
    if (/Timeout/i.test(msg)) return new Error(`Timed out acting on ${this.describeTarget(target || {}) || "the page"}. It may be hidden, disabled, or covered. Take a new snapshot.`);
    return new Error(msg.split("\n")[0]);
  }

  async markPointer(locator) {
    const box = await locator.boundingBox().catch(() => null);
    if (box) this.broadcast({ type: "agent-pointer", x: box.x + box.width / 2, y: box.y + box.height / 2 });
  }

  async agentSnapshot({ maxChars = 16_000 } = {}) {
    const page = await this.agentPage();
    let snap = await page.ariaSnapshot({ mode: "ai", timeout: 10_000 }).catch((err) => `(snapshot failed: ${String(err?.message || err).split("\n")[0]})`);
    // Long text runs cost tokens without helping the agent act.
    snap = snap.split("\n").map((l) => (l.length > 220 ? `${l.slice(0, 200)}… (truncated)` : l)).join("\n");
    const truncated = snap.length > maxChars;
    if (truncated) snap = `${snap.slice(0, maxChars)}\n… (snapshot cut at ${maxChars} chars; scroll or navigate to see more)`;
    this.note("snapshot", page.url());
    const state = await this.state();
    return { url: shortUrl(state.url), title: state.title, tabs: state.tabs.map((t) => ({ ...t, url: shortUrl(t.url) })), snapshot: snap, truncated };
  }

  async agentScreenshot() {
    const page = await this.agentPage();
    const buf = await page.screenshot({ type: "jpeg", quality: 60, scale: "css", timeout: 15_000 });
    this.note("screenshot", page.url());
    return { url: page.url(), title: await page.title().catch(() => ""), base64: buf.toString("base64"), mediaType: "image/jpeg" };
  }

  /** The agent's own navigations stay on public addresses on every profile (a page could prompt-inject one). */
  async checkAgentUrl(url) {
    if (this.restricted || process.env.BROWSER_AGENT_PRIVATE !== "1") {
      if (await allowedForRestricted(url)) return;
      let origin = "";
      try { origin = new URL(url).origin; } catch { /* not a URL */ }
      if (!this.restricted && origin && this.userOrigins.has(origin)) return;
      throw new Error("The agent can't open private, internal, or local addresses the user hasn't opened. Ask the user to open it once from the Browser view's address bar (a dev server, for example); after that you can use it.");
    }
  }

  async agentGoto(rawUrl) {
    const url = normalizeAddress(rawUrl);
    await this.checkAgentUrl(url);
    this.note("goto", url);
    return this.act(async (page) => {
      await page.goto(url, { waitUntil: "commit", timeout: 30_000 });
      return {};
    });
  }

  async agentClick(target) {
    this.note("click", this.describeTarget(target));
    try {
      return await this.act(async (page) => {
        const loc = await this.resolve(page, target);
        await this.markPointer(loc);
        await loc.click({ timeout: 8_000 });
        return { clicked: this.describeTarget(target) };
      });
    } catch (err) { throw this.agentError(err, target); }
  }

  async agentType(target, text, { clear = false, submit = false } = {}) {
    this.note("type", `${this.describeTarget(target)}${clear ? " (cleared)" : ""}${submit ? " + Enter" : ""}`);
    try {
      return await this.act(async (page) => {
        const loc = await this.resolve(page, target);
        await this.markPointer(loc);
        await loc.click({ timeout: 8_000 });
        if (clear) { await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.press("Delete"); }
        // Real key events, so comboboxes, date pickers and contenteditable react like they do for a person.
        await page.keyboard.type(String(text), { delay: 12 });
        // Read the field back so the agent can confirm the text landed without a screenshot.
        const fieldText = await loc.evaluate((el) => {
          const v = "value" in el && typeof el.value === "string" ? el.value : el.innerText || el.textContent || "";
          return v.length > 400 ? `…${v.slice(-400)}` : v;
        }).catch(() => null);
        if (submit) await page.keyboard.press("Enter");
        return { typed: String(text).length, ...(fieldText !== null ? { fieldText } : {}) };
      });
    } catch (err) { throw this.agentError(err, target); }
  }

  async agentPress(key) {
    this.note("press", key);
    return this.act(async (page) => { await page.keyboard.press(String(key)); return { pressed: key }; });
  }

  async agentScroll(direction = "down", amount = 0.8) {
    this.note("scroll", direction);
    return this.act(async (page) => {
      const dy = (direction === "up" ? -1 : 1) * Math.round(this.viewport.height * Math.min(3, Math.max(0.1, amount)));
      await page.mouse.wheel(0, dy);
      return { scrolled: direction };
    });
  }

  async agentTabs(action = "list", id, url) {
    await this.agentPage();
    if (action === "new") {
      if (url) await this.checkAgentUrl(normalizeAddress(url));
      this.note("new tab", url || "");
      const p = await this.context.newPage();
      if (url) await p.goto(normalizeAddress(url), { waitUntil: "commit", timeout: 30_000 }).catch(() => {});
    } else if (action === "select" || action === "close") {
      const target = [...this.pageIds].find(([, pid]) => pid === Number(id))?.[0];
      if (!target) throw new Error(`No tab ${id}. List tabs to see current ids.`);
      this.note(`${action} tab`, String(id));
      if (action === "select") await this.activate(target);
      else await target.close();
    }
    const s = await this.state();
    return { tabs: s.tabs };
  }

  /** Ask the human to take over (login, 2FA, captcha, a decision). */
  requestHuman(reason) {
    this.note("needs you", reason, { needsHuman: true });
    this.broadcast({ type: "needs-human", reason: String(reason).slice(0, 300) });
    return { requested: true };
  }

  async close() {
    const ctx = this.context;
    this.context = null;
    if (ctx) await ctx.close().catch(() => {});
    this.display?.stop();
    this.display = null;
  }
}

/**
 * The shared browser for one profile. `restricted` profiles (non-admin users)
 * can't reach loopback, private, or tailnet addresses.
 */
export function getBrowserSession({ dataDir, userId, profile = "default", restricted }) {
  // Non-admins get one profile; each profile is a whole Chromium.
  const safeProfile = restricted ? "default" : (String(profile).replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || "default");
  const key = `${userId}:${safeProfile}`;
  let s = sessions.get(key);
  if (s && s.restricted !== !!restricted) {
    // Role changed: drop the old session and its viewers so nothing relaunches it with stale rules.
    s.evicted = true;
    for (const v of s.viewers) v.close?.();
    void s.close();
    sessions.delete(key);
    s = undefined;
  }
  if (!s) {
    const running = [...sessions.values()].filter((x) => x.context || x.starting).length;
    if (running >= MAX_SESSIONS) throw new Error(`Too many shared browsers are running (${MAX_SESSIONS}). Try again shortly.`);
    s = new BrowserSession(key, join(dataDir, "browser-profiles", String(userId), safeProfile), !!restricted);
    sessions.set(key, s);
  }
  return s;
}

/** An existing running session for this user/profile, without starting one. */
export function peekBrowserSession({ userId, profile = "default" }) {
  const safeProfile = String(profile).replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || "default";
  const s = sessions.get(`${userId}:${safeProfile}`);
  return s && s.context ? s : null;
}

// Close browsers nobody is watching or driving.
const REAPER_KEY = Symbol.for("stranger-agents.browser.reaper");
if (!globalThis[REAPER_KEY]) {
  globalThis[REAPER_KEY] = setInterval(() => {
    for (const s of sessions.values()) {
      if (s.context && !s.viewers.size && Date.now() - s.lastUse > IDLE_MS) void s.close();
    }
    for (const [host, entry] of dnsCache) if (entry.until < Date.now()) dnsCache.delete(host);
  }, 60_000);
  globalThis[REAPER_KEY].unref?.();
}
