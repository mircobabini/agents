#!/usr/bin/env node
// Egress proxy for jailed jobs: HTTP CONNECT + absolute-URI HTTP over a unix socket, public internet only,
// web ports only (JOBS_EGRESS_PORTS, default 80,443), never this host's own addresses (JOBS_EGRESS_DENY adds more).
import net from "node:net";
import http from "node:http";
import dns from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import { pathToFileURL } from "node:url";

// [base, prefix bits]: this-network, private, CGNAT, loopback, link-local, IETF/test/benchmark ranges, 6to4 relay, multicast + reserved + broadcast.
const BLOCKED_V4 = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
];

/** Dotted IPv4 → 4 bytes, or null. */
export function v4Bytes(ip) {
  if (!net.isIPv4(ip)) return null;
  return ip.split(".").map(Number);
}

/** Any valid IPv6 text form (compressed, full, embedded dotted tail, zone id) → 16 bytes, or null. */
export function v6Bytes(ip) {
  let s = String(ip).replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (!net.isIPv6(s)) return null;
  const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const b = v4Bytes(tail[1]);
    if (!b) return null;
    s = s.slice(0, -tail[1].length) + `${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const groups = [...head, ...Array(Math.max(0, fill)).fill("0"), ...rest];
  if (groups.length !== 8) return null;
  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = parseInt(g, 16);
    out.push(n >> 8, n & 0xff);
  }
  return out;
}

function inV4(bytes, [base, bits]) {
  const b = base.split(".").map(Number);
  for (let i = 0; i < 4; i++) {
    const take = Math.max(0, Math.min(8, bits - i * 8));
    if (take === 0) return true;
    const mask = (0xff << (8 - take)) & 0xff;
    if ((bytes[i] & mask) !== (b[i] & mask)) return false;
  }
  return true;
}

function v4Blocked(bytes) {
  return BLOCKED_V4.some((range) => inV4(bytes, range));
}

const zero = (bytes, from, to) => bytes.slice(from, to).every((x) => x === 0);

/** The IPv4 address an IPv6 address carries (mapped, compatible, SIIT, NAT64 well-known prefix, 6to4), else null. */
export function embeddedV4(b) {
  if (zero(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) return b.slice(12); // ::ffff:0:0/96 mapped
  if (zero(b, 0, 12)) return b.slice(12); // ::/96 compatible (also :: and ::1)
  if (zero(b, 0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) return b.slice(12); // ::ffff:0:0:0/96 SIIT
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(b, 4, 12)) return b.slice(12); // 64:ff9b::/96 NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return b.slice(2, 6); // 2002::/16 6to4
  return null;
}

function v6Blocked(b) {
  const v4 = embeddedV4(b);
  if (v4) return v4Blocked(v4);
  // Globally routable unicast is 2000::/3 only; that also excludes ULA fc00::/7, link/site-local fe80::/9, multicast ff00::/8, 100::/64 discard.
  if ((b[0] & 0xe0) !== 0x20) return true;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true; // 2001::/32 Teredo
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32 documentation
  if (b[0] === 0x20 && b[1] === 0x01 && (b[2] & 0xfe) === 0) return true; // 2001::/23 IETF protocol assignments (ORCHID, benchmarking, AMT…)
  return false;
}

/** True unless `ip` is a literal public unicast address. Anything unparseable is blocked. */
export function isBlocked(ip) {
  const v4 = v4Bytes(String(ip));
  if (v4) return v4Blocked(v4);
  const v6 = v6Bytes(ip);
  if (v6) return v6Blocked(v6);
  return true;
}

/** An address as bytes, with IPv4 carried in IPv6 unwrapped to its 4 bytes; null if unparseable. */
function addrBytes(ip) {
  const v4 = v4Bytes(String(ip));
  if (v4) return v4;
  const v6 = v6Bytes(ip);
  if (!v6) return null;
  return embeddedV4(v6) || v6;
}

/** "a.b.c.d", "a.b.c.d/n", "v6" or "v6/n" → { bytes, bits }, or null. */
export function parseCidr(spec) {
  const [ip, len, extra] = String(spec).trim().split("/");
  if (extra !== undefined) return null;
  const bytes = addrBytes(ip);
  if (!bytes) return null;
  const max = bytes.length * 8;
  const bits = len === undefined ? max : Number(len);
  if (!Number.isInteger(bits) || bits < 0 || bits > max || (len !== undefined && !/^\d+$/.test(len))) return null;
  return { bytes, bits };
}

/** True when `ip` falls inside any of the parsed CIDRs (same family only). */
export function inDenyList(ip, deny) {
  const b = addrBytes(ip);
  if (!b) return false;
  return deny.some((c) => {
    if (c.bytes.length !== b.length) return false;
    for (let i = 0; i < b.length; i++) {
      const take = Math.max(0, Math.min(8, c.bits - i * 8));
      if (take === 0) return true;
      const mask = (0xff << (8 - take)) & 0xff;
      if ((b[i] & mask) !== (c.bytes[i] & mask)) return false;
    }
    return true;
  });
}

/**
 * Addresses a job must never reach: every address and on-link subnet of this host's interfaces (its public IP on a
 * cloud box, its global IPv6 and LAN neighbours' v6 on a home box), plus `extra` (JOBS_EGRESS_DENY: IPs or CIDRs,
 * e.g. a NAT'd public IP that isn't on any interface).
 * @param {{ interfaces?: ReturnType<typeof os.networkInterfaces>, extra?: string }} [opts]
 */
export function hostDenyList({ interfaces = os.networkInterfaces(), extra = process.env.JOBS_EGRESS_DENY || "" } = {}) {
  const out = [];
  for (const list of Object.values(interfaces)) {
    for (const a of list || []) {
      for (const spec of [a.address, a.cidr]) {
        const c = spec ? parseCidr(spec) : null;
        if (c) out.push(c);
      }
    }
  }
  for (const spec of String(extra).split(",").map((x) => x.trim()).filter(Boolean)) {
    const c = parseCidr(spec);
    if (!c) throw new Error(`JOBS_EGRESS_DENY: bad address or CIDR "${spec}"`);
    out.push(c);
  }
  return out;
}

/** "80,443" → Set of ports (JOBS_EGRESS_PORTS). */
export function parsePorts(raw = process.env.JOBS_EGRESS_PORTS || "80,443") {
  const ports = new Set();
  for (const p of String(raw).split(",").map((x) => x.trim()).filter(Boolean)) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`JOBS_EGRESS_PORTS: bad port "${p}"`);
    ports.add(n);
  }
  return ports;
}

/**
 * Resolve once and dial the vetted address so a DNS rebind can't swap in a private IP.
 * @param {string} host
 * @param {(host: string, opts: { all: true }) => Promise<Array<{ address: string }>>} [lookup]
 * @param {Array<{ bytes: number[], bits: number }>} [deny] host addresses to refuse as well
 */
export async function resolvePublic(host, lookup = dns.lookup, deny = []) {
  const bare = String(host).replace(/^\[|\]$/g, "");
  const addrs = net.isIP(bare) ? [{ address: bare }] : await lookup(bare, { all: true });
  if (!addrs.length) throw new Error("no address");
  const bad = addrs.find((a) => isBlocked(a.address));
  if (bad) throw new Error(`blocked ${bad.address}`);
  const own = addrs.find((a) => inDenyList(a.address, deny));
  if (own) throw new Error(`blocked ${own.address} (this host)`);
  return addrs[0].address;
}

/** "host:port", "[v6]:port" or a bare host → { host, port }. */
export function parseConnectTarget(target) {
  const raw = String(target);
  const m = raw.match(/^\[([^\]]+)\](?::(\d+))?$/) || raw.match(/^([^:]+)(?::(\d+))?$/);
  if (m) return { host: m[1], port: Number(m[2]) || 443 };
  return { host: raw, port: 443 };
}

/**
 * @param {{ log?: (line: string) => void, lookup?: (host: string, opts: { all: true }) => Promise<Array<{ address: string }>>,
 *   deny?: Array<{ bytes: number[], bits: number }>, ports?: Set<number> }} [opts]
 */
export function createEgressProxy({ log = () => {}, lookup, deny = hostDenyList(), ports = parsePorts() } = {}) {
  const checkPort = (port) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("bad port");
    if (!ports.has(port)) throw new Error(`port ${port} not allowed`);
  };
  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url); } catch { res.writeHead(400).end("absolute URL required"); return; }
    if (url.protocol !== "http:") { res.writeHead(400).end("use CONNECT for https"); return; }
    const port = Number(url.port || 80);
    try {
      checkPort(port);
      const ip = await resolvePublic(url.hostname, lookup, deny);
      log(`HTTP ${url.hostname}:${port}`);
      const up = http.request({ host: ip, port, method: req.method, path: url.pathname + url.search,
        headers: { ...req.headers, host: url.host } }, (r) => { res.writeHead(r.statusCode || 502, r.headers); r.pipe(res); });
      up.on("error", () => res.destroy());
      req.pipe(up);
    } catch (e) {
      log(`DENY ${url.hostname} ${e.message}`);
      res.writeHead(403).end(`egress denied: ${e.message}`);
    }
  });

  server.on("connect", async (req, client, head) => {
    const { host, port } = parseConnectTarget(req.url);
    try {
      checkPort(port);
      const ip = await resolvePublic(host, lookup, deny);
      log(`CONNECT ${host}:${port}`);
      const up = net.connect(port, ip, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) up.write(head);
        up.pipe(client); client.pipe(up);
      });
      up.on("error", () => client.destroy());
      client.on("error", () => up.destroy());
    } catch (e) {
      log(`DENY ${host}:${port} ${e.message}`);
      client.end(`HTTP/1.1 403 Forbidden\r\n\r\negress denied: ${e.message}\n`);
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sock = process.argv[2];
  const logPath = process.argv[3] || null;
  if (!sock) {
    console.error("usage: egress-proxy.mjs <socket-path> [log-path]");
    process.exit(2);
  }
  const log = (line) => { if (logPath) try { fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`); } catch {} };
  const server = createEgressProxy({ log });
  try { fs.unlinkSync(sock); } catch {}
  server.listen(sock, () => { fs.chmodSync(sock, 0o600); console.log(`egress proxy on ${sock}`); });
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { server.close(); try { fs.unlinkSync(sock); } catch {} process.exit(0); });
}
