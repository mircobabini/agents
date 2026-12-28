// The jail's egress proxy: address classification and CONNECT refusals for every loopback/private spelling.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEgressProxy, hostDenyList, inDenyList, isBlocked, parseCidr, parseConnectTarget, parsePorts, resolvePublic, v6Bytes } from "../worker/jail/egress-proxy.mjs";

const BLOCKED = [
  // loopback
  "127.0.0.1", "127.255.255.254", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:7f00:0001",
  "0:0:0:0:0:ffff:7f00:1", "0000:0000:0000:0000:0000:ffff:7f00:0001", "::7f00:1", "::127.0.0.1", "::ffff:0:7f00:1",
  "64:ff9b::7f00:1", "64:ff9b::127.0.0.1", "2002:7f00:1::", "2002:7f00:0001:0:0:0:0:1", "[::ffff:7f00:1]",
  // RFC 1918
  "10.0.0.1", "172.16.5.4", "172.31.255.255", "192.168.1.20", "::ffff:a00:1", "::ffff:10.0.0.1", "::a00:1",
  "::ffff:c0a8:114", "::ffff:ac10:1", "64:ff9b::c0a8:114", "2002:c0a8:114::1",
  // CGNAT / Tailscale
  "100.64.0.1", "100.100.20.30", "100.127.255.255", "::ffff:6464:1", "::ffff:100.100.100.100", "2002:6464:141e::",
  // link-local and cloud metadata
  "169.254.169.254", "169.254.0.1", "::ffff:a9fe:a9fe", "::ffff:169.254.169.254", "::a9fe:a9fe", "64:ff9b::a9fe:a9fe",
  "fe80::1", "fe80::1%eth0", "febf::1",
  // this-network, broadcast, multicast, reserved, test nets
  "0.0.0.0", "0.1.2.3", "255.255.255.255", "224.0.0.1", "239.1.1.1", "240.0.0.1", "192.0.2.1", "198.51.100.7",
  "203.0.113.9", "198.18.0.1", "192.0.0.8", "::ffff:0.0.0.0", "::ffff:ffff:ffff",
  // IPv6 special: unspecified, ULA, site-local, multicast, discard, Teredo, documentation, ORCHID
  "::", "fc00::1", "fd12:3456::1", "fec0::1", "ff02::1", "ff05::2", "100::1", "2001:0:4136:e378::1",
  "2001:db8::1", "2001:10::1", "2001:20::1",
  // junk
  "localhost", "example.com", "", "1.2.3", "::ffff:1.2.3.4.5", "1:2:3:4:5:6:7:8:9",
];

const ALLOWED = [
  "8.8.8.8", "1.1.1.1", "93.184.215.14", "172.32.0.1", "100.128.0.1", "169.255.0.1", "11.0.0.1",
  "2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001:80b::200e",
  "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808", "2002:808:808::1",
];

test("isBlocked refuses every private, loopback, link-local and special form, including hex IPv4-in-IPv6", () => {
  for (const ip of BLOCKED) assert.equal(isBlocked(ip), true, `${ip} must be blocked`);
});

test("isBlocked allows public unicast addresses, including public IPv4 carried in IPv6", () => {
  for (const ip of ALLOWED) assert.equal(isBlocked(ip), false, `${ip} must be allowed`);
});

test("v6Bytes expands compressed, full, and dotted-tail forms to the same bytes", () => {
  const want = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0x7f, 0, 0, 1];
  assert.deepEqual(v6Bytes("::ffff:7f00:1"), want);
  assert.deepEqual(v6Bytes("::ffff:127.0.0.1"), want);
  assert.deepEqual(v6Bytes("0:0:0:0:0:ffff:7f00:0001"), want);
  assert.equal(v6Bytes("not-an-ip"), null);
});

test("resolvePublic refuses a hostname when any resolved address is private", async () => {
  const lookup = async () => [{ address: "93.184.215.14" }, { address: "::ffff:a00:1" }];
  await assert.rejects(resolvePublic("rebind.example", lookup as never), /blocked ::ffff:a00:1/);
  assert.equal(await resolvePublic("ok.example", (async () => [{ address: "8.8.8.8" }]) as never), "8.8.8.8");
  assert.deepEqual(parseConnectTarget("[::ffff:7f00:1]:8080"), { host: "::ffff:7f00:1", port: 8080 });
  assert.deepEqual(parseConnectTarget("example.com:443"), { host: "example.com", port: 443 });
});

/** CONNECT through the proxy's unix socket; resolves with the proxy's status line. */
function connectVia(sock: string, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock, () => c.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = "";
    c.on("data", (d) => {
      buf += d.toString();
      if (buf.includes("\r\n")) {
        c.destroy();
        resolve(buf.split("\r\n")[0]);
      }
    });
    c.on("error", reject);
    c.setTimeout(5000, () => { c.destroy(); reject(new Error("timeout")); });
  });
}

test("CONNECT to a host loopback listener is refused with 403 in every spelling", async () => {
  const dir = mkdtempSync(join(tmpdir(), "egress-"));
  const hits: string[] = [];
  const target = net.createServer((s) => { hits.push("hit"); s.end(); });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
  const port = (target.address() as net.AddressInfo).port;
  const sock = join(dir, "egress.sock");
  const proxy = createEgressProxy({ lookup: (async () => [{ address: "127.0.0.1" }]) as never, deny: [], ports: new Set([port]) });
  await new Promise<void>((r) => proxy.listen(sock, () => r()));
  try {
    for (const host of [
      "127.0.0.1", "[::1]", "[::ffff:7f00:1]", "[::ffff:127.0.0.1]", "[0:0:0:0:0:ffff:7f00:1]", "[::7f00:1]",
      "[64:ff9b::7f00:1]", "[2002:7f00:1::]", "[::ffff:a9fe:a9fe]", "localhost", "rebind.example",
    ]) {
      const line = await connectVia(sock, `${host}:${port}`);
      assert.match(line, /^HTTP\/1\.1 403/, `${host}:${port} → ${line}`);
    }
    assert.deepEqual(hits, [], "the loopback listener was never reached");
  } finally {
    proxy.close();
    target.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const FAKE_IFACES = {
  lo: [{ address: "127.0.0.1", cidr: "127.0.0.1/8", family: "IPv4", internal: true }],
  eth0: [
    { address: "198.199.80.17", cidr: "198.199.80.17/20", family: "IPv4", internal: false },
    { address: "2604:a880:400:d1::9:1", cidr: "2604:a880:400:d1::9:1/64", family: "IPv6", internal: false },
  ],
};

test("hostDenyList covers this host's interface addresses and subnets plus JOBS_EGRESS_DENY", () => {
  const deny = hostDenyList({ interfaces: FAKE_IFACES as never, extra: "93.184.215.14, 2a00:1450::/32" });
  for (const ip of ["198.199.80.17", "::ffff:198.199.80.17", "::ffff:c6c7:5011", "198.199.95.254", "2604:a880:400:d1::1", "93.184.215.14", "2a00:1450:4001::1"]) {
    assert.equal(inDenyList(ip, deny), true, `${ip} must be denied`);
  }
  for (const ip of ["198.199.96.1", "2604:a880:400:d2::1", "8.8.8.8", "93.184.215.15"]) {
    assert.equal(inDenyList(ip, deny), false, `${ip} must not be denied`);
  }
  assert.throws(() => hostDenyList({ interfaces: {}, extra: "not-an-ip" }), /JOBS_EGRESS_DENY/);
  assert.equal(parseCidr("10.0.0.0/33"), null);
  assert.deepEqual(parseCidr("10.1.2.3/8"), { bytes: [10, 1, 2, 3], bits: 8 });
});

test("parsePorts defaults to web ports and rejects junk", () => {
  assert.deepEqual([...parsePorts("80,443")], [80, 443]);
  assert.deepEqual([...parsePorts(" 443 ")], [443]);
  assert.throws(() => parsePorts("443,smtp"), /JOBS_EGRESS_PORTS/);
});

test("resolvePublic refuses a public address that belongs to this host", async () => {
  const deny = hostDenyList({ interfaces: FAKE_IFACES as never, extra: "" });
  await assert.rejects(resolvePublic("198.199.80.17", undefined, deny), /this host/);
  await assert.rejects(resolvePublic("self.example", (async () => [{ address: "2604:a880:400:d1::9:1" }]) as never, deny), /this host/);
  assert.equal(await resolvePublic("8.8.8.8", undefined, deny), "8.8.8.8");
});

test("CONNECT refuses non-web ports and this host's public address before dialing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "egress-"));
  const sock = join(dir, "egress.sock");
  const lines: string[] = [];
  const proxy = createEgressProxy({ log: (l) => lines.push(l), deny: hostDenyList({ interfaces: {}, extra: "8.8.4.4" }), ports: parsePorts("80,443") });
  await new Promise<void>((r) => proxy.listen(sock, () => r()));
  try {
    for (const target of ["8.8.8.8:25", "8.8.8.8:587", "8.8.8.8:22", "8.8.8.8:6379", "8.8.4.4:443", "[::ffff:808:404]:443"]) {
      const line = await connectVia(sock, target);
      assert.match(line, /^HTTP\/1\.1 403/, `${target} → ${line}`);
    }
    assert.ok(lines.some((l) => /port 25 not allowed/.test(l)));
    assert.ok(lines.some((l) => /this host/.test(l)));
    assert.ok(!lines.some((l) => l.startsWith("CONNECT")), "nothing was dialed");
  } finally {
    proxy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
