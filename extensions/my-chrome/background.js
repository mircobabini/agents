// Stranger Agents "My Chrome": relays DevTools commands between the app and
// tabs the user explicitly shares. Nothing else in the browser is reachable.

/** CDP the app may send to a shared tab. No Network, Storage, Target or Browser domains (cookies, other tabs). */
const ALLOWED = new Set([
  "Page.enable", "Page.navigate", "Page.reload", "Page.getNavigationHistory", "Page.navigateToHistoryEntry",
  "Page.startScreencast", "Page.stopScreencast", "Page.screencastFrameAck", "Page.captureScreenshot",
  "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText",
  "DOM.scrollIntoViewIfNeeded", "DOM.getContentQuads", "DOM.resolveNode", "DOM.focus",
  "Accessibility.getFullAXTree",
  "Runtime.evaluate", "Runtime.callFunctionOn",
]);
/** Events forwarded back to the app. */
const EVENTS = new Set(["Page.screencastFrame", "Page.frameNavigated", "Page.loadEventFired", "Page.navigatedWithinDocument"]);

let ws = null;
let status = "unpaired"; // unpaired | connecting | connected | denied | offline
let retry = 0;
let pingTimer = null;

async function config() {
  const { pairing } = await chrome.storage.local.get("pairing");
  return pairing || null;
}

async function sharedTabs() {
  const { shared = [] } = await chrome.storage.session.get("shared");
  return shared;
}

async function setShared(list) {
  await chrome.storage.session.set({ shared: [...new Set(list)] });
  await sendTabs();
}

function setStatus(s) {
  status = s;
  chrome.runtime.sendMessage({ type: "status", status }).catch(() => {});
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

async function sendTabs() {
  const ids = await sharedTabs();
  const tabs = [];
  for (const id of ids) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (t) tabs.push({ id: t.id, url: t.url || "", title: t.title || "" });
    await chrome.action.setBadgeText({ tabId: id, text: t ? "ON" : "" }).catch(() => {});
  }
  send({ type: "tabs", tabs });
}

async function connect() {
  const pairing = await config();
  if (!pairing) { setStatus("unpaired"); return; }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  setStatus("connecting");
  const url = pairing.u.replace(/^http/, "ws") + "/api/browser-ext";
  let socket;
  try { socket = new WebSocket(url); } catch { scheduleReconnect(); return; }
  ws = socket;
  socket.onopen = () => socket.send(JSON.stringify({ type: "hello", key: pairing.k, version: chrome.runtime.getManifest().version }));
  socket.onmessage = (ev) => { void onMessage(ev.data); };
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    clearInterval(pingTimer);
    if (status !== "denied") { setStatus("offline"); scheduleReconnect(); }
  };
}

function scheduleReconnect() {
  const delay = Math.min(30_000, 1000 * 2 ** retry++);
  setTimeout(() => { void connect(); }, delay);
}

async function onMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (msg.type === "welcome") {
    retry = 0;
    setStatus("connected");
    // Traffic every 20s keeps the service worker (and this socket) alive.
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ type: "ping" }), 20_000);
    await sendTabs();
    return;
  }
  if (msg.type === "denied") { setStatus("denied"); ws?.close(); return; }
  if (msg.type === "cdp") {
    const shared = await sharedTabs();
    if (!shared.includes(msg.tabId)) { send({ type: "cdp-result", id: msg.id, error: "That tab isn't shared." }); return; }
    if (!ALLOWED.has(msg.method)) { send({ type: "cdp-result", id: msg.id, error: `${msg.method} isn't allowed by the extension.` }); return; }
    try {
      const result = await chrome.debugger.sendCommand({ tabId: msg.tabId }, msg.method, msg.params || {});
      send({ type: "cdp-result", id: msg.id, result: result || {} });
    } catch (err) {
      send({ type: "cdp-result", id: msg.id, error: String(err?.message || err) });
    }
  }
}

async function share(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:|^about:blank/.test(tab.url || "")) throw new Error("Only web pages can be shared.");
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (err) {
    if (!/already attached/i.test(String(err?.message || err))) throw err;
  }
  await setShared([...(await sharedTabs()), tabId]);
}

async function unshare(tabId) {
  await chrome.debugger.detach({ tabId }).catch(() => {});
  await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  await setShared((await sharedTabs()).filter((id) => id !== tabId));
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId && EVENTS.has(method)) send({ type: "cdp-event", tabId: source.tabId, method, params });
});

// The user dismissed Chrome's "is debugging this browser" bar, or the tab crashed.
chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) void sharedTabs().then((list) => setShared(list.filter((id) => id !== source.tabId)));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void sharedTabs().then((list) => { if (list.includes(tabId)) void setShared(list.filter((id) => id !== tabId)); });
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!info.title && !info.url) return;
  void sharedTabs().then((list) => { if (list.includes(tabId)) void sendTabs(); });
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    if (msg.type === "get-status") {
      const pairing = await config();
      return { status, server: pairing?.u ?? null, shared: await sharedTabs() };
    }
    if (msg.type === "pair") {
      let pairing;
      try { pairing = JSON.parse(atob(String(msg.code).trim().replace(/-/g, "+").replace(/_/g, "/"))); } catch { throw new Error("That doesn't look like a pairing code."); }
      if (!pairing?.u || !/^https?:\/\//.test(pairing.u) || !String(pairing.k || "").startsWith("fg_")) throw new Error("That doesn't look like a pairing code.");
      await chrome.storage.local.set({ pairing });
      ws?.close();
      ws = null;
      retry = 0;
      await connect();
      return { ok: true };
    }
    if (msg.type === "unpair") {
      for (const id of await sharedTabs()) await unshare(id);
      await chrome.storage.local.remove("pairing");
      ws?.close();
      ws = null;
      setStatus("unpaired");
      return { ok: true };
    }
    if (msg.type === "share") { await share(msg.tabId); return { ok: true }; }
    if (msg.type === "unshare") { await unshare(msg.tabId); return { ok: true }; }
    return { error: "unknown" };
  })().then(reply, (err) => reply({ error: String(err?.message || err) }));
  return true;
});

// Wake-ups: browser start, install, and a periodic alarm in case the worker was stopped.
chrome.runtime.onStartup.addListener(() => { void connect(); });
chrome.runtime.onInstalled.addListener(() => { void connect(); });
chrome.alarms.create("reconnect", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => { if (!ws) void connect(); });
void connect();
