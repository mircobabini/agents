// The jail's Claude credential proxy: token source, header rewriting, and refusals.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxy, hostToken, upstreamHeaders } from "../worker/jail/anthropic-proxy.mjs";

test("hostToken prefers CLAUDE_CODE_OAUTH_TOKEN, else reads the credentials file fresh, and refuses an expired token", () => {
  const dir = mkdtempSync(join(tmpdir(), "aproxy-"));
  try {
    const creds = join(dir, ".credentials.json");
    assert.deepEqual(hostToken({ env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-long" }, credsPath: creds }), { token: "sk-ant-oat01-long" });
    assert.match(hostToken({ env: {}, credsPath: creds }).error!, /missing or unreadable/);
    writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: "tok-1", expiresAt: Date.now() + 3600_000 } }));
    assert.deepEqual(hostToken({ env: {}, credsPath: creds }), { token: "tok-1" });
    writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: "tok-2", expiresAt: Date.now() + 3600_000 } }));
    assert.deepEqual(hostToken({ env: {}, credsPath: creds }), { token: "tok-2" }, "re-read on every call");
    writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: "tok-3", expiresAt: Date.now() + 10_000 } }));
    assert.match(hostToken({ env: {}, credsPath: creds }).error!, /expired/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upstreamHeaders drops the job's credentials and hop-by-hop headers and adds the host token + oauth beta", () => {
  const out = upstreamHeaders(
    { authorization: "Bearer jail-placeholder", "x-api-key": "sk-ant-api03-x", host: "127.0.0.1:3129", connection: "keep-alive",
      "anthropic-beta": "claude-code-20250219", "anthropic-version": "2023-06-01", "content-type": "application/json" },
    "real-token",
  );
  assert.equal(out.authorization, "Bearer real-token");
  assert.equal(out["x-api-key"], undefined);
  assert.equal(out.connection, undefined);
  assert.equal(out.host, "api.anthropic.com");
  assert.equal(out["anthropic-beta"], "claude-code-20250219,oauth-2025-04-20");
  assert.equal(out["anthropic-version"], "2023-06-01");
  assert.equal(upstreamHeaders({ "anthropic-beta": "oauth-2025-04-20,x" }, "t")["anthropic-beta"], "oauth-2025-04-20,x");
});

test("the proxy answers the connectivity probe, refuses non-/v1 paths, and returns 401 without a usable host token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aproxy-"));
  const sock = join(dir, "a.sock");
  const lines: string[] = [];
  const server = createProxy({ credsPath: join(dir, "missing.json"), log: (l: string) => void lines.push(l) });
  await new Promise<void>((r) => server.listen(sock, () => r()));
  const req = (method: string, path: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const r = http.request({ socketPath: sock, method, path, headers: { authorization: "Bearer x" } }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      });
      r.on("error", reject);
      r.end(method === "POST" ? "{}" : undefined);
    });
  const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    assert.equal((await req("HEAD", "/api/hello")).status, 200);
    assert.equal((await req("GET", "/api/oauth/profile")).status, 403);
    assert.equal((await req("POST", "/v1/../api/x")).status, 403);
    const r = await req("POST", "/v1/messages?beta=true");
    assert.equal(r.status, 401);
    assert.match(r.body, /no Claude login on the worker host/);
  } finally {
    if (saved !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
