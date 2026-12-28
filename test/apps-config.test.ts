import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  listAppsForRole,
  loadAppsConfig,
  requestHostOrigins,
  toClientApp,
  validateAppOrigin,
  validateHealthUrl,
} from "../lib/apps-config.ts";

function makeTempAppsFile(data: unknown): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-apps-test-"));
  const file = path.join(dir, "apps.json");
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data, null, 2));
  return { dir, file };
}

test("absent config/apps.json returns empty list", () => {
  const missing = path.join(os.tmpdir(), `does-not-exist-${Date.now()}.json`);
  assert.deepEqual(loadAppsConfig({ configPath: missing }), []);
});

test("validateAppOrigin accepts separate Tailscale and subdomain origins, rejects same-origin and non-http(s)", () => {
  const disallowed = new Set(["https://agents.example.com", "http://127.0.0.1:3018"]);
  assert.equal(
    validateAppOrigin("https://app-host.tail00000.ts.net:3880", disallowed)?.origin,
    "https://app-host.tail00000.ts.net:3880",
  );
  assert.equal(
    validateAppOrigin("https://slate.example.com/?project=demo", disallowed)?.origin,
    "https://slate.example.com",
  );
  assert.equal(validateAppOrigin("https://agents.example.com/apps/slate", disallowed), null);
  assert.equal(validateAppOrigin("http://127.0.0.1:3018/apps/slate", disallowed), null);
  assert.equal(validateAppOrigin("javascript:alert(1)", disallowed), null);
  assert.equal(validateAppOrigin("data:text/html,<script>1</script>", disallowed), null);
  assert.equal(validateAppOrigin("not-a-url", disallowed), null);
});

test("validateHealthUrl allows loopback or app origin only", () => {
  assert.equal(validateHealthUrl("http://127.0.0.1:3880/api/health", "https://slate.example.com"), "http://127.0.0.1:3880/api/health");
  assert.equal(validateHealthUrl("http://localhost:3870/api/health", "https://haystack.example.com"), "http://localhost:3870/api/health");
  assert.equal(validateHealthUrl("https://slate.example.com/healthz", "https://slate.example.com"), "https://slate.example.com/healthz");
  assert.equal(validateHealthUrl("https://evil.example.com/internal", "https://slate.example.com"), null);
  assert.equal(validateHealthUrl("http://169.254.169.254/latest/meta-data/", "https://slate.example.com"), null);
});

test("loadAppsConfig filters same-origin entries, defaults allowedRoles to admin, and toClientApp strips healthUrl", () => {
  const { dir, file } = makeTempAppsFile([
    {
      id: "slate",
      name: "Slate",
      description: "Storyboard app",
      url: "https://app-host.tail00000.ts.net:3880",
      healthUrl: "http://127.0.0.1:3880/api/health",
      icon: "film",
      category: "Video",
      pinnedToRail: true,
    },
    {
      id: "public-tool",
      name: "Team Tool",
      url: "https://tool.example.com",
      allowedRoles: ["member"],
      healthUrl: "https://evil.example.com/ssrf",
    },
    {
      id: "same-origin-bad",
      name: "Bad",
      url: "https://agents.example.com/apps/bad",
    },
    {
      id: "req-host-bad",
      name: "Bad Req Host",
      url: "http://127.0.0.1:3018/apps/bad",
    },
  ]);

  try {
    const req = new Request("http://127.0.0.1:3018/api/apps", {
      headers: { host: "127.0.0.1:3018" },
    });
    const hostOrigins = requestHostOrigins(req, "https://agents.example.com");
    const adminApps = listAppsForRole("admin", { configPath: file, hostOrigins });
    assert.deepEqual(adminApps.map((a) => a.id), ["slate", "public-tool"]);
    assert.equal(adminApps[0].healthUrl, "http://127.0.0.1:3880/api/health");
    assert.equal(adminApps[0].pinnedToRail, true);
    assert.equal(adminApps[1].healthUrl, undefined, "unrelated healthUrl must be dropped");

    const memberApps = listAppsForRole("member", { configPath: file, hostOrigins });
    assert.deepEqual(memberApps.map((a) => a.id), ["public-tool"]);

    const client = toClientApp(adminApps[0], "online");
    assert.equal("healthUrl" in client, false);
    assert.equal(client.status, "online");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
