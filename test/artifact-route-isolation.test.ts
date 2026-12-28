import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "artifact-route-"));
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
  db.getDb().prepare("INSERT INTO users (email, name, role) VALUES ('owner@example.com', 'Owner', 'admin')").run().lastInsertRowid,
);

function bundle(visibility: "public" | "private") {
  const row = db.createPublishedArtifact({ title: "t", rootPath: "index.html", visibility, createdBy: userId });
  storage.writeBundleFile(row.short_code, "index.html", Buffer.from("<html><head></head><body>root</body></html>"));
  storage.writeBundleFile(row.short_code, "pages/child.html", Buffer.from("<html><head></head><body>child</body></html>"));
  storage.writeBundleFile(row.short_code, "pic.svg", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>"));
  return row.short_code as string;
}

async function get(code: string, path: string[] = [], headers: Record<string, string> = {}) {
  return route.GET(new Request(`https://agents.example/artifacts/${code}/${path.join("/")}`, { headers }), {
    params: Promise.resolve({ code, path: path.length ? path : undefined }),
  });
}

const sandboxed = (res: Response) => /(^|,\s*)sandbox\b/.test(res.headers.get("content-security-policy") || "");

test("every artifact response is sandboxed: root, child HTML, SVG, and range", async () => {
  const code = bundle("public");
  for (const res of [
    await get(code),
    await get(code, ["pages", "child.html"]),
    await get(code, ["pic.svg"]),
    await get(code, ["pages", "child.html"], { range: "bytes=0-10" }),
  ]) {
    assert.ok(sandboxed(res), `missing sandbox on ${res.status} ${res.headers.get("content-type")}`);
    assert.doesNotMatch(res.headers.get("content-security-policy") || "", /frame-ancestors/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  }
});

test("child HTML gets a base href for its own directory", async () => {
  const code = bundle("public");
  const html = await (await get(code, ["pages", "child.html"])).text();
  assert.match(html, new RegExp(`<base href="/artifacts/${code}/pages/">`));
});

test("private bundles redirect to the configured app URL, never a forwarded host", async () => {
  const code = bundle("private");
  // A non-session bearer keeps getApiSession off next/headers (no request scope in tests).
  const anon = await get(code, ["pages", "child.html"], { "x-forwarded-host": "evil.example", authorization: "Bearer none" });
  assert.ok([302, 303, 307].includes(anon.status));
  assert.ok(anon.headers.get("location")?.startsWith("https://agents.example/login?next="));
  const badToken = await get(code, ["@t=00000000000000000000000000000000", "pic.svg"], { authorization: "Bearer none" });
  assert.ok([302, 303, 307].includes(badToken.status), "a bad token is not a session");
  assert.equal(badToken.headers.get("access-control-allow-origin"), null);
});

test("public assets are CORS-open so sandboxed documents can load them", async () => {
  const code = bundle("public");
  assert.equal((await get(code, ["pic.svg"])).headers.get("access-control-allow-origin"), "*");
});

test("token lane: valid token gets CORS and a child base on the lane", async () => {
  const code = bundle("private");
  // Mirrors assetToken() in the route (route modules may only export handlers).
  const token = createHmac("sha256", appConfig.jwtSecret)
    .update(`artifact-assets:${code}:${Math.floor(Date.now() / (10 * 60 * 1000))}`)
    .digest("hex")
    .slice(0, 32);
  const asset = await get(code, [`@t=${token}`, "pic.svg"], { authorization: "Bearer none" });
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("access-control-allow-origin"), "*");
  const child = await get(code, [`@t=${token}`, "pages", "child.html"], { authorization: "Bearer none" });
  assert.match(await child.text(), new RegExp(`<base href="/artifacts/${code}/@t=[0-9a-f]{32}/pages/">`));
  assert.ok(sandboxed(child));
});

test("not-found responses carry the security headers too", async () => {
  const res = await get(bundle("public"), ["nope.html"]);
  assert.equal(res.status, 404);
  assert.ok(sandboxed(res));
});
