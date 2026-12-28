// public/sw.js push and notificationclick handlers, run in a fake service worker scope.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

type FakeWindow = { url: string; focused: number; navigatedTo: string[]; controlled: boolean; focus(): Promise<FakeWindow>; navigate(url: string): Promise<FakeWindow | null> };

function fakeWindow(url: string, controlled = true): FakeWindow {
  const w: FakeWindow = {
    url, focused: 0, navigatedTo: [], controlled,
    async focus() { w.focused++; return w; },
    async navigate(to: string) { if (!w.controlled) throw new TypeError("not controlled"); w.navigatedTo.push(to); w.url = to; return w; },
  };
  return w;
}

function loadWorker(windows: FakeWindow[]) {
  const listeners: Record<string, (e: unknown) => void> = {};
  const opened: string[] = [];
  const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
  const badge: number[] = [];
  const self = {
    location: { origin: "https://agents.example.com" },
    addEventListener: (type: string, fn: (e: unknown) => void) => { listeners[type] = fn; },
    skipWaiting: () => {},
    clients: {
      claim: () => {},
      matchAll: async () => windows,
      openWindow: async (url: string) => { opened.push(url); return null; },
    },
    registration: { showNotification: async (title: string, options: Record<string, unknown>) => { shown.push({ title, options }); } },
    navigator: { setAppBadge: async (n: number) => { badge.push(n); }, clearAppBadge: async () => { badge.push(0); } },
  };
  runInNewContext(readFileSync("public/sw.js", "utf8"), { self, caches: {}, fetch: () => {}, URL, Promise, console });
  async function click(threadId: string | null) {
    const waits: Promise<unknown>[] = [];
    listeners.notificationclick({ notification: { data: { threadId }, close() {} }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  }
  async function push(data: unknown) {
    const waits: Promise<unknown>[] = [];
    listeners.push({ data: { json: () => data }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  }
  return { click, push, opened, shown, badge };
}

const chatUrl = "https://agents.example.com/#chat/thr1";

test("a click navigates an open app window to the chat and focuses it", async () => {
  const login = fakeWindow("https://agents.example.com/login");
  const app = fakeWindow("https://agents.example.com/#chat/other");
  const sw = loadWorker([login, app]);
  await sw.click("thr1");
  assert.deepEqual(app.navigatedTo, [chatUrl]);
  assert.equal(app.focused, 1);
  assert.equal(login.focused, 0);
  assert.deepEqual(sw.opened, []);
});

test("a click with only a login window open opens a new window on the chat", async () => {
  const login = fakeWindow("https://agents.example.com/login");
  const sw = loadWorker([login]);
  await sw.click("thr1");
  assert.deepEqual(sw.opened, [chatUrl]);
  assert.equal(login.focused, 0);
});

test("an in-app artifact window (installed PWA opens artifacts in place) is reused, but the / shell wins when both are open", async () => {
  const login = fakeWindow("https://agents.example.com/login");
  const artifact = fakeWindow("https://agents.example.com/artifacts/abc123");
  let sw = loadWorker([login, artifact]);
  await sw.click("thr1");
  assert.deepEqual(artifact.navigatedTo, [chatUrl]);
  assert.equal(login.focused, 0);
  assert.deepEqual(sw.opened, []);

  const artifact2 = fakeWindow("https://agents.example.com/artifacts/abc123");
  const app = fakeWindow("https://agents.example.com/");
  sw = loadWorker([artifact2, app]);
  await sw.click("thr1");
  assert.deepEqual(app.navigatedTo, [chatUrl]);
  assert.deepEqual(artifact2.navigatedTo, []);
});

test("a window that refuses focus is still moved to the chat", async () => {
  const app = fakeWindow("https://agents.example.com/");
  app.focus = async () => { throw new Error("Not allowed to focus a window."); };
  const sw = loadWorker([app]);
  await sw.click("thr1");
  assert.deepEqual(app.navigatedTo, [chatUrl]);
  assert.equal(JSON.stringify(sw.opened), "[]");
});

test("an app window this worker doesn't control gets a new window instead", async () => {
  const app = fakeWindow("https://agents.example.com/", false);
  const sw = loadWorker([app]);
  await sw.click("thr1");
  assert.deepEqual(sw.opened, [chatUrl]);
});

test("no windows: opens the chat; no thread: opens the app", async () => {
  const sw = loadWorker([]);
  await sw.click("thr 2");
  await sw.click(null);
  assert.equal(JSON.stringify(sw.opened), JSON.stringify(["https://agents.example.com/#chat/thr%202", "https://agents.example.com/"]));
});

test("a push shows the notification and sets the badge from its count", async () => {
  const sw = loadWorker([]);
  await sw.push({ title: "Rent", body: "Needs you", tag: "needs-t1-1", threadId: "t1", badge: 4 });
  await sw.push({ title: "Rent", body: "Decision: x", tag: "decision-d1", threadId: "t1", badge: 0 });
  assert.equal(sw.shown[0].title, "Rent");
  assert.equal(sw.shown[0].options.tag, "needs-t1-1");
  assert.equal(JSON.stringify(sw.shown[0].options.data), JSON.stringify({ threadId: "t1" }));
  assert.equal(JSON.stringify(sw.badge), "[4,0]");
});

test("content-hashed Next static assets bypass the worker and preserve HTTP caching", () => {
  let onFetch!: (event: unknown) => void;
  const requests: unknown[] = [];
  runInNewContext(readFileSync("public/sw.js", "utf8"), {
    self: { location: { origin: "https://agents.example.com" }, addEventListener: (type: string, fn: (e: unknown) => void) => { if (type === "fetch") onFetch = fn; } },
    URL, fetch: (...args: unknown[]) => { requests.push(args); return Promise.resolve(null); },
  });
  for (const path of ["/_next/static/chunks/abc.js", "/_next/static/css/abc.css", "/_next/static/media/font.woff2", "/api/threads"]) {
    onFetch({ request: { method: "GET", url: `https://agents.example.com${path}` }, respondWith: () => assert.fail(`intercepted ${path}`) });
  }
  assert.equal(requests.length, 0);
  let intercepted = false;
  onFetch({ request: { method: "GET", url: "https://agents.example.com/_next/image?url=x" }, respondWith: () => { intercepted = true; } });
  assert.equal(intercepted, true);
  assert.equal(requests.length, 1);
});
