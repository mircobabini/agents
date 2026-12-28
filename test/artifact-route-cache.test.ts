import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "artifact-cache-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_URL = "https://agents.example";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const db = await import("../lib/db" + ".ts");
const { appConfig } = await import("../config/app" + ".ts");
const { createHmac } = await import("node:crypto");
const storage = await import("../lib/published-artifacts-storage" + ".ts");
const route = await import("../app/artifacts/[code]/[[...path]]/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const userId = Number(
  db.getDb().prepare("INSERT INTO users (email, name, role) VALUES ('cache@example.com', 'Cache', 'admin')").run().lastInsertRowid,
);

function bundle(visibility: "public" | "private") {
  const row = db.createPublishedArtifact({ title: "t", rootPath: "index.html", visibility, createdBy: userId });
  storage.writeBundleFile(row.short_code, "index.html", Buffer.from("<html><head></head><body>root</body></html>"));
  storage.writeBundleFile(row.short_code, "app.js", Buffer.from("console.log(1)"));
  return row.short_code as string;
}

async function get(code: string, path: string[] = [], query = "", headers: Record<string, string> = {}) {
  return route.GET(new Request(`https://agents.example/artifacts/${code}/${path.join("/")}${query}`, { headers }), {
    params: Promise.resolve({ code, path: path.length ? path : undefined }),
  });
}

test("public HTML revalidates every load and carries validators", async () => {
  const code = bundle("public");
  const res = await get(code);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "public, no-cache");
  assert.match(res.headers.get("etag") || "", /^W\/"/);
  assert.equal(res.headers.get("last-modified"), null);
});

test("matching If-None-Match gets a 304 with no body", async () => {
  const code = bundle("public");
  const etag = (await get(code)).headers.get("etag")!;
  const res = await get(code, [], "", { "if-none-match": etag });
  assert.equal(res.status, 304);
  assert.equal(await res.text(), "");
  assert.equal(res.headers.get("etag"), etag);
  assert.equal(res.headers.get("cache-control"), "public, no-cache");
});

test("a republished file gets a new ETag", async () => {
  const code = bundle("public");
  const before = (await get(code, ["app.js"])).headers.get("etag")!;
  storage.writeBundleFile(code, "app.js", Buffer.from("console.log(2)"));
  const later = new Date(Date.now() + 5000);
  utimesSync(storage.resolveBundlePath(code, "app.js"), later, later);
  const res = await get(code, ["app.js"], "", { "if-none-match": before });
  assert.equal(res.status, 200);
  assert.notEqual(res.headers.get("etag"), before);
});

test("unversioned assets cache briefly, versioned ones longer", async () => {
  const code = bundle("public");
  assert.equal((await get(code, ["app.js"])).headers.get("cache-control"), "public, max-age=300, stale-while-revalidate=86400");
  assert.equal((await get(code, ["app.js"], "?v=20261115")).headers.get("cache-control"), "public, max-age=86400");
  assert.equal((await get(code, ["app.js"], "?other=1")).headers.get("cache-control"), "public, max-age=300, stale-while-revalidate=86400");
});

test("versioned assets cache a day, not a year, and revalidated assets keep CORS", async () => {
  const code = bundle("public");
  const res = await get(code, ["app.js"], "?v=2");
  assert.equal(res.headers.get("cache-control"), "public, max-age=86400");
  const again = await get(code, ["app.js"], "?v=2", { "if-none-match": res.headers.get("etag")! });
  assert.equal(again.status, 304);
  assert.equal(again.headers.get("access-control-allow-origin"), "*");
});

test("raw root revalidates and has its own ETag", async () => {
  const code = bundle("public");
  const raw = await get(code, [], "?raw=1");
  assert.equal(raw.headers.get("cache-control"), "public, no-cache");
  assert.notEqual(raw.headers.get("etag"), (await get(code)).headers.get("etag"));
});

test("private bundles stay no-store with no validators, even with a matching If-None-Match", async () => {
  const code = bundle("private");
  // Mirrors assetToken() in the route (route modules may only export handlers).
  const token = createHmac("sha256", appConfig.jwtSecret)
    .update(`artifact-assets:${code}:${Math.floor(Date.now() / (10 * 60 * 1000))}`)
    .digest("hex")
    .slice(0, 32);
  const res = await get(code, [`@t=${token}`, "app.js"], "", { authorization: "Bearer none", "if-none-match": "*" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(res.headers.get("etag"), null);
});

test("ranged HTML is served raw without the rewritten page's validator", async () => {
  const code = bundle("public");
  const res = await get(code, ["index.html"], "", { range: "bytes=0-5" });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("etag"), null);
});
