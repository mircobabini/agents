import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

function loadWorker() {
  const listeners = new Map();
  const deletedCaches = [];
  const fetches = [];
  let cacheMatchCalls = 0;

  const cachedAsset = { source: "cache" };
  const networkAsset = { source: "network" };
  const context = {
    URL,
    caches: {
      async delete(name) {
        deletedCaches.push(name);
      },
      async keys() {
        return ["agents-sw-v1", "agents-sw-v2", "agents-sw-v3", "unrelated-cache"];
      },
      async match() {
        cacheMatchCalls += 1;
        return cachedAsset;
      },
      async open() {
        return {
          async addAll() {},
          async put() {},
        };
      },
    },
    async fetch(request, options) {
      fetches.push({ options, request });
      return networkAsset;
    },
    self: {
      clients: { async claim() {} },
      location: { origin: "https://agents.example" },
      addEventListener(type, listener) {
        listeners.set(type, listener);
      },
      skipWaiting() {},
    },
  };

  vm.runInNewContext(source, context, { filename: "public/sw.js" });
  return {
    cachedAsset,
    deletedCaches,
    fetches,
    getCacheMatchCalls: () => cacheMatchCalls,
    listeners,
    networkAsset,
  };
}

test("activation removes stale service-worker caches", async () => {
  const worker = loadWorker();
  let activation;

  worker.listeners.get("activate")({
    waitUntil(promise) {
      activation = promise;
    },
  });
  await activation;

  assert.deepEqual(worker.deletedCaches, ["agents-sw-v1", "agents-sw-v2"]);
});

test("Next static assets bypass the service worker for browser HTTP caching", () => {
  const worker = loadWorker();
  for (const path of ["chunks/turbopack-runtime.js", "css/app.css", "media/font.woff2"]) {
    let response;
    worker.listeners.get("fetch")({
      request: {
        method: "GET",
        mode: "cors",
        url: `https://agents.example/_next/static/${path}`,
      },
      respondWith(promise) { response = promise; },
    });
    assert.equal(response, undefined);
  }
  assert.equal(worker.getCacheMatchCalls(), 0);
  assert.equal(worker.fetches.length, 0);
});

test("other Next paths bypass Cache Storage and revalidate", async () => {
  const worker = loadWorker();
  let response;
  const request = {
    method: "GET",
    mode: "cors",
    url: "https://agents.example/_next/image?url=x",
  };

  worker.listeners.get("fetch")({
    request,
    respondWith(promise) {
      response = promise;
    },
  });

  assert.equal(await response, worker.networkAsset);
  assert.equal(worker.getCacheMatchCalls(), 0);
  assert.equal(worker.fetches.length, 1);
  assert.equal(worker.fetches[0].request, request);
  assert.equal(worker.fetches[0].options.cache, "no-cache");
});

test("stable public assets remain cache-first", async () => {
  const worker = loadWorker();
  let response;

  worker.listeners.get("fetch")({
    request: {
      method: "GET",
      mode: "cors",
      url: "https://agents.example/icons/icon-192.png",
    },
    respondWith(promise) {
      response = promise;
    },
  });

  assert.equal(await response, worker.cachedAsset);
  assert.equal(worker.getCacheMatchCalls(), 1);
  assert.equal(worker.fetches.length, 0);
});
