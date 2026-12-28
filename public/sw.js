// Stranger Agents service worker — minimal app shell cache + network-first for navigations.
// Hand-rolled so we don't pull in next-pwa or other webpack-coupled plugins.

const VERSION = "agents-sw-v3";
const PRECACHE = [
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) => cache.addAll(PRECACHE)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith("agents-sw-") && key !== VERSION)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  // Same-origin only — never touch model APIs or other cross-origin requests.
  if (url.origin !== self.location.origin) return;

  // Never cache the chat API, auth endpoints, or any /api/ routes.
  if (url.pathname.startsWith("/api/")) return;

  // Content-hashed chunks use Next's immutable browser HTTP cache headers.
  if (url.pathname.startsWith("/_next/static/")) return;

  // Next owns the cache semantics for its other build assets. In particular, runtime
  // chunk URLs may survive across builds while their contents change. Keeping
  // those responses in Cache Storage can make a new build request chunks that
  // no longer exist, so always revalidate them with the origin instead.
  if (url.pathname.startsWith("/_next/")) {
    event.respondWith(fetch(req, { cache: "no-cache" }));
    return;
  }

  // For navigation requests (HTML), use network-first with a cached fallback.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(VERSION).then((cache) => cache.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match("/")))
    );
    return;
  }

  // For stable public assets, cache-first.
  if (
    url.pathname.startsWith("/icons/") ||
    url.pathname === "/manifest.webmanifest" ||
    /\.(png|jpg|jpeg|svg|webp|ico|woff2?|ttf|otf)$/i.test(url.pathname)
  ) {
    event.respondWith(
      caches.match(req).then((hit) => {
        if (hit) return hit;
        return fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
  }
});

// Web Push: a decision card or a chat that needs the person, sent while no tab is in use.
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { /* not JSON */ }
  const title = typeof data.title === "string" && data.title ? data.title : "Stranger Agents";
  const options = {
    body: typeof data.body === "string" ? data.body : "Needs you",
    tag: typeof data.tag === "string" ? data.tag : undefined,
    icon: "/icons/icon-192.png",
    data: { threadId: typeof data.threadId === "string" ? data.threadId : null },
  };
  const jobs = [self.registration.showNotification(title, options)];
  // The push carries the count, so the icon badge updates with the app closed.
  if (typeof data.badge === "number" && self.navigator && "setAppBadge" in self.navigator) {
    jobs.push((data.badge > 0 ? self.navigator.setAppBadge(data.badge) : self.navigator.clearAppBadge()).catch(() => {}));
  }
  event.waitUntil(Promise.all(jobs));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const threadId = event.notification.data && event.notification.data.threadId;
  const url = new URL(threadId ? `/#chat/${encodeURIComponent(threadId)}` : "/", self.location.origin).href;
  event.waitUntil(openChat(url));
});

// Land on the chat: reuse an app window ("/" shell, or an in-app "/artifacts/" page) and navigate it, else open one.
async function openChat(url) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const app =
    windows.find((w) => { const u = new URL(w.url); return u.origin === self.location.origin && u.pathname === "/"; }) ||
    windows.find((w) => { const u = new URL(w.url); return u.origin === self.location.origin && u.pathname.startsWith("/artifacts/"); });
  if (!app) return self.clients.openWindow(url);
  let target = app;
  try { target = (await app.focus()) || app; } catch { /* focus refused; still move it to the chat */ }
  try {
    // A hash-only change stays in the page; the app follows it through popstate.
    const landed = await target.navigate(url);
    if (landed) return landed;
  } catch { /* not controlled by this worker, or navigation refused */ }
  return self.clients.openWindow(url);
}
