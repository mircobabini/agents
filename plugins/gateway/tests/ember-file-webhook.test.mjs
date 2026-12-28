import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EmberClient } from "../src/platforms/ember/client.js";
import { normalizeEmberConfig } from "../src/platforms/ember/config.js";

test("HTTP webhook turn waits for separate room upload, downloads the signed bot URL and keeps recall text clean", async (t) => {
  const at = Date.parse("2026-01-01T12:00:00Z");
  let elapsed = 0;
  const fileText = "Synthetic report content ".repeat(10000);
  const posted = [];
  const root = { id: "m1", created_at: new Date(at).toISOString(), creator: { id: "u1", name: "Example user", role: "member" }, body: { plain_text: "Read this file", html: "<p>Read this file</p>" } };
  const upload = { id: "f1", created_at: new Date(at + 1000).toISOString(), creator: root.creator, body: { plain_text: "report.txt", html: "" },
    attachment: { filename: "report.txt", content_type: "text/plain", byte_size: 190000, path: "/rooms/r1/file-key/files/blob/signature/report.txt" } };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname.endsWith("/messages")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(url.searchParams.has("thread") ? [root] : elapsed >= 1000 ? [root, upload] : [root]));
    } else if (req.method === "GET" && url.pathname === upload.attachment.path) {
      res.end(fileText);
    } else if (["POST", "PATCH", "PUT"].includes(req.method)) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      posted.push(Buffer.concat(chunks).toString());
      res.writeHead(201, { Location: "/rooms/r1/@answer" });
      res.end();
    } else { res.writeHead(204); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const turns = [];
  const client = new EmberClient({
    deployment: { identity: { assistant_name: "Botley" }, profiles: { defaults: { chat: { label: "chat" } } } },
    settings: { ...normalizeEmberConfig({ enabled: true, origin, webhook_secret: "synthetic-webhook-secret", bot_key: "bot-key", ack_boost: false, watch_threads: false }), port: 0 },
    logger: { log() {}, warn() {}, error() {} },
    turnHandler: async (args) => { turns.push(args); return { text: "Read the report.", toolsUsed: [] }; },
  });
  const collect = client.collectTurnFiles.bind(client);
  client.collectTurnFiles = (delivery) => collect(delivery, { now: () => elapsed, sleep: async (ms) => { elapsed += ms; }, initialMs: 1800, maxMs: 6000, pollMs: 200 });
  await client.start();
  t.after(() => client.stop());
  const response = await fetch(`http://127.0.0.1:${client.server.address().port}/ember/synthetic-webhook-secret`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      user: { id: "u1", name: "Example user" }, room: { id: "r1", name: "example", path: "/rooms/r1/bot-key/messages" },
      message: { id: "m1", body: { html: "<p>Read this file</p>", plain: "Read this file" }, path: "/rooms/r1/@m1" },
    }),
  });
  assert.equal(response.status, 204);
  await client.whenIdle();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].userText, "Read this file");
  assert.match(turns[0].text, /Synthetic report content/);
  assert.ok(turns[0].text.length > 100000);
  assert.equal(elapsed, 6000);
  assert.ok(posted.some((body) => body.includes("Read the report")));
});
