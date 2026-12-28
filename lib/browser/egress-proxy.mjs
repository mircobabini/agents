/**
 * Egress filter for restricted (non-admin) shared-browser profiles: the jobs
 * jail's proxy (worker/jail/egress-proxy.mjs), listening on 127.0.0.1 so
 * Chromium can use it with --proxy-server. Every plain request and CONNECT
 * tunnel (HTTPS, WebSockets, each redirect hop) is resolved once, refused for
 * non-public addresses and this host's own addresses, and dialed at the
 * checked IP, so DNS rebinding can't swap it.
 */
import { createEgressProxy, hostDenyList, parsePorts } from "../../worker/jail/egress-proxy.mjs";

const KEY = Symbol.for("stranger-agents.browser.egress-proxy");

/** This host's interface addresses and subnets, plus BROWSER_EGRESS_DENY (else JOBS_EGRESS_DENY), e.g. the NAT IP. */
export function browserDenyList() {
  return hostDenyList({ extra: process.env.BROWSER_EGRESS_DENY ?? process.env.JOBS_EGRESS_DENY ?? "" });
}

/** Start the filtering proxy once per process; resolves to its port. */
export function startEgressProxy() {
  if (globalThis[KEY]) return globalThis[KEY];
  globalThis[KEY] = new Promise((resolve, reject) => {
    const server = createEgressProxy({
      deny: browserDenyList(),
      ports: parsePorts(process.env.BROWSER_EGRESS_PORTS || "80,443,8080,8443"),
    });
    server.on("clientError", (_err, socket) => socket.destroy());
    server.on("error", (err) => { globalThis[KEY] = null; reject(err); });
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
    server.unref();
  });
  return globalThis[KEY];
}
