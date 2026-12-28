import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, get as httpGet } from "node:http";
import { once } from "node:events";
import { runInNewContext } from "node:vm";
import { WebSocket, WebSocketServer } from "ws";

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`${signal} drains SSE and all WebSocket servers within the short grace period`, { timeout: 4000 }, async (t) => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: ready\n\n");
    });
    const wsServers = [new WebSocketServer({ noServer: true }), new WebSocketServer({ noServer: true }), new WebSocketServer({ noServer: true })];
    server.on("upgrade", (req, socket, head) => {
      wsServers[Number(req.url?.slice(1))].handleUpgrade(req, socket, head, () => {});
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as { port: number };
    const url = `http://127.0.0.1:${address.port}`;
    const stream = httpGet(url);
    const [response] = await once(stream, "response");
    response.resume();
    const clients = wsServers.map((_, i) => new WebSocket(`${url.replace("http", "ws")}/${i}`));
    await Promise.all(clients.map((client) => once(client, "open")));
    const closeCodes: number[] = [];
    clients.forEach((client) => client.on("close", (code) => closeCodes.push(code)));
    t.after(() => {
      stream.destroy();
      server.closeAllConnections();
      server.close();
      clients.forEach((client) => client.terminate());
      wsServers.forEach((ws) => ws.close());
    });
    const signals = new Map<string, () => void>();
    let exit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { exit = resolve; });
    let dbClosed = false;
    let appClosed = false;
    let terminalKilled = false;
    const source = readFileSync("server.mjs", "utf8");
    const start = source.indexOf("  const SHUTDOWN_GRACE_MS =");
    const end = source.indexOf('\n});', start);
    assert.ok(start > 0 && end > start);
    runInNewContext(source.slice(start, end), {
      server, wss: wsServers[0], browserWss: wsServers[1], extWss: wsServers[2],
      terminals: new Set([{ kill: () => { terminalKilled = true; } }]),
      app: { close: async () => { appClosed = true; } }, db: { close: () => { dbClosed = true; } },
      process: { on: (name: string, fn: () => void) => signals.set(name, fn), exit },
      setTimeout, Promise, console: { log() {}, error() {} },
    });
    const began = Date.now();
    signals.get(signal)!();
    signals.get(signal)!();
    assert.equal(await exited, 0);
    assert.ok(Date.now() - began < 2000);
    assert.deepEqual(closeCodes.sort(), [1001, 1001, 1001]);
    assert.ok(appClosed && dbClosed && terminalKilled);
  });
}

test("a throwing WebSocket terminate does not prevent other clients or HTTP streams from draining", async () => {
  const signals = new Map<string, () => void>();
  const timers = new Map<number, () => void>();
  let httpClosed = false;
  let laterClientTerminated = false;
  let finishHttpClose!: () => void;
  let exitCode: number | undefined;
  const clients = new Set([
    { close() {}, terminate() { throw new Error("socket already gone"); } },
    { close() {}, terminate() { laterClientTerminated = true; } },
  ]);
  const wsServer = { clients, close() {} };
  const source = readFileSync("server.mjs", "utf8");
  const start = source.indexOf("  const SHUTDOWN_GRACE_MS =");
  const end = source.indexOf('\n});', start);
  runInNewContext(source.slice(start, end), {
    server: {
      close: (done: () => void) => { finishHttpClose = done; },
      closeAllConnections: () => { httpClosed = true; finishHttpClose(); },
    },
    wss: wsServer, browserWss: { ...wsServer, clients: new Set() }, extWss: { ...wsServer, clients: new Set() },
    terminals: new Set(), app: {}, db: null,
    process: { on: (name: string, fn: () => void) => signals.set(name, fn), exit: (code: number) => { exitCode = code; } },
    setTimeout: (fn: () => void, delay: number) => { timers.set(delay, fn); return { unref() {} }; },
    Promise, console: { log() {}, error() {} },
  });
  signals.get("SIGTERM")!();
  timers.get(500)!();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(laterClientTerminated);
  assert.ok(httpClosed);
  assert.equal(exitCode, 0);
});
