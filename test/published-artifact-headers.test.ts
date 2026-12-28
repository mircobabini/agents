// CSP for job-built published bundles: scoped to the bundle's own path on the host the browser used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { jobBundleCsp, jobBundleHeaders, requestHost } from "../lib/published-artifact-headers.ts";

const req = (headers: Record<string, string>) => new Request("http://0.0.0.0:3017/artifacts/abc", { headers });

test("same-origin sources are scoped to /artifacts/<code>/ on the request host", () => {
  const csp = jobBundleCsp("Ab_c-1", "agents.example.com");
  const dirs = Object.fromEntries(csp.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1).join(" ")]));
  assert.equal(dirs["default-src"], "'none'");
  assert.equal(dirs["script-src"], "'unsafe-inline'");
  assert.equal(dirs["connect-src"], "agents.example.com/artifacts/Ab_c-1/");
  assert.equal(dirs["media-src"], "agents.example.com/artifacts/Ab_c-1/ blob:");
  assert.equal(dirs["img-src"], "agents.example.com/artifacts/Ab_c-1/ data: blob:");
  assert.equal(dirs["base-uri"], "agents.example.com/artifacts/Ab_c-1/");
  assert.equal(dirs["form-action"], "'none'");
  assert.equal(dirs["frame-ancestors"], "'self'");
  assert.throws(() => jobBundleCsp("a b;", "x"), /invalid bundle code/);
});

test("the host comes from x-forwarded-host, then host; anything odd falls back to 'self'", () => {
  assert.equal(requestHost(req({ host: "127.0.0.1:3293" })), "127.0.0.1:3293");
  assert.equal(requestHost(req({ host: "a.example.com", "x-forwarded-host": "agents.example.com, proxy.local" })), "agents.example.com");
  assert.equal(requestHost(req({ host: "[::1]:3017" })), "[::1]:3017");
  assert.equal(requestHost(req({ host: "evil.com; script-src *" })), null);
  assert.match(jobBundleCsp("abc", null), /connect-src 'self'/);
  const h = jobBundleHeaders("abc", req({ host: "127.0.0.1:3293" }));
  assert.equal(h["X-Content-Type-Options"], "nosniff");
  assert.equal(h["Cross-Origin-Opener-Policy"], "same-origin");
  assert.match(h["Content-Security-Policy"], /connect-src 127\.0\.0\.1:3293\/artifacts\/abc\//);
});
