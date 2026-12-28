#!/usr/bin/env node
// Inside the jail: forward 127.0.0.1:<port> to a host proxy's unix socket, for each <socket>=<port> pair.
import net from "node:net";

const pairs = process.argv.slice(2).length ? process.argv.slice(2) : ["/run/jobs/egress.sock=3128"];
for (const pair of pairs) {
  const i = pair.lastIndexOf("=");
  const sock = pair.slice(0, i);
  const port = Number(pair.slice(i + 1));
  net.createServer((c) => {
    const up = net.connect(sock);
    c.pipe(up); up.pipe(c);
    up.on("error", () => c.destroy());
    c.on("error", () => up.destroy());
  }).listen(port, "127.0.0.1");
}
