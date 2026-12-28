import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { allowedForRestricted, isPrivateAddress, normalizeAddress } from "../lib/browser/manager.mjs";
import os from "node:os";
import { startEgressProxy } from "../lib/browser/egress-proxy.mjs";

test("private and special addresses are private", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.100.1.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::7f00:1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::1", "198.18.0.1", "::ffff:0:7f00:1", "fec0::1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "172.32.0.1", "100.63.0.1", "2606:4700::1111"]) assert.equal(isPrivateAddress(ip), false, ip);
});

test("restricted profiles can't reach internal hosts or non-web schemes", async () => {
  for (const u of ["http://localhost:3018/", "http://127.0.0.1/", "http://[::1]/", "http://printer.lan/", "http://box.local/", "http://intranet/", "file:///etc/passwd", "chrome://settings", "http://169.254.169.254/latest", "https://x.tail1234.ts.net/", "http://[::ffff:7f00:1]/", "http://[::ffff:a9fe:a9fe]/latest", "http://[::7f00:1]/", "http://[64:ff9b::a9fe:a9fe]/", "ws://example.com/", "wss://example.com/"]) {
    assert.equal(await allowedForRestricted(u), false, u);
  }
  assert.equal(await allowedForRestricted("about:blank"), true);
  assert.equal(await allowedForRestricted("https://93.184.215.14/"), true);
});

test("address bar text becomes a URL or a search", () => {
  assert.equal(normalizeAddress("example.com"), "https://example.com");
  assert.equal(normalizeAddress("example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(normalizeAddress("https://example.com"), "https://example.com");
  assert.equal(normalizeAddress("localhost:3000"), "http://localhost:3000");
  assert.equal(normalizeAddress("127.0.0.1:8080/x"), "http://127.0.0.1:8080/x");
  assert.equal(normalizeAddress("how do agents work"), "https://duckduckgo.com/?q=how%20do%20agents%20work");
  assert.equal(normalizeAddress(""), "about:blank");
});

test("this host's own interface addresses are private", () => {
  const own = Object.values(os.networkInterfaces()).flat().map((a) => a.address).filter((a) => !a.startsWith("fe80"));
  assert.ok(own.length > 0);
  for (const ip of own) assert.equal(isPrivateAddress(ip), true, ip);
});

test("egress proxy blocks private targets for plain requests and CONNECT tunnels", async () => {
  const target = http.createServer((_req, res) => res.end("internal secret"));
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  const port = await startEgressProxy();
  const viaProxy = (opts) => new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, ...opts });
    req.on("response", (res) => { let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, body: b })); });
    req.on("connect", (res, socket) => { socket.destroy(); resolve({ status: res.statusCode }); });
    req.on("error", (e) => resolve({ error: e.message }));
    req.end();
  });
  const plain = await viaProxy({ method: "GET", path: `http://127.0.0.1:${target.address().port}/` });
  assert.equal(plain.status, 403);
  assert.ok(!String(plain.body).includes("internal secret"));
  const tunnel = await viaProxy({ method: "CONNECT", path: `127.0.0.1:${target.address().port}` });
  assert.equal(tunnel.status, 403);
  const mapped = await viaProxy({ method: "CONNECT", path: `[::ffff:7f00:1]:${target.address().port}` });
  assert.equal(mapped.status, 403);
  target.close();
});
