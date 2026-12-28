import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// proxy.ts lets any `Authorization: Bearer fg_…` through to the handler, so a
// handler that relies on the proxy alone is unauthenticated. Every API route
// must call an auth helper itself, or be listed here with the reason it's public.
// Keyed "<METHOD> <path>". This proves each handler *calls* an auth helper
// (directly or through a local function that does), not that it checks the result.
const PUBLIC_ROUTES: Record<string, string> = {
  "GET app/api/models/route.ts": "model catalog for the login page",
  "GET app/api/auth/callback/route.ts": "OAuth callback",
  "POST app/api/auth/login/route.ts": "sign-in",
  "POST app/api/auth/logout/route.ts": "sign-out",
  "GET app/api/auth/logout/route.ts": "sign-out",
  "GET app/api/auth/verify/route.ts": "magic-link verification",
  "GET app/api/auth/config/route.ts": "login page config",
  "REEXPORT app/api/dropbox/route.ts": "re-exports file-inbox, whose handlers are checked on their own",
  "GET app/api/connection-proxy/[key]/[...path]/route.ts": "session panes' connection proxy: loopback stamp plus a per-pane key",
  "POST app/api/connection-proxy/[key]/[...path]/route.ts": "session panes' connection proxy: loopback stamp plus a per-pane key",
  "PUT app/api/connection-proxy/[key]/[...path]/route.ts": "session panes' connection proxy: loopback stamp plus a per-pane key",
  "PATCH app/api/connection-proxy/[key]/[...path]/route.ts": "session panes' connection proxy: loopback stamp plus a per-pane key",
  "DELETE app/api/connection-proxy/[key]/[...path]/route.ts": "session panes' connection proxy: loopback stamp plus a per-pane key",
  "GET app/api/github-proxy/[key]/[...path]/route.ts": "session panes' GitHub proxy: loopback stamp plus a per-pane key",
  "POST app/api/github-proxy/[key]/[...path]/route.ts": "session panes' GitHub proxy: loopback stamp plus a per-pane key",
  "PATCH app/api/github-proxy/[key]/[...path]/route.ts": "session panes' GitHub proxy: loopback stamp plus a per-pane key",
};

const AUTH_CALL =
  /\b(getApiSession|getSessionFromCookie|requireThreadAccess|requireAdmin\w*|requireJobsUser|requireWorker|requireSessionsAdmin|requireSessionsUser|requireOwnedSessionThread\w*|requireReadableSessionThread|verifySessionToken)\s*\(/;
const DECL = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^export\s+const\s+(\w+)|^export\s*\{[^}]*\}\s*from/gm;

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return routeFiles(p);
    return name === "route.ts" ? [p] : [];
  });
}

/** Top-level function bodies by name, plus whether the file re-exports handlers. */
function declarations(src: string): { fns: Map<string, { exported: boolean; body: string }>; reexport: boolean } {
  const marks = [...src.matchAll(DECL)];
  const fns = new Map<string, { exported: boolean; body: string }>();
  let reexport = false;
  marks.forEach((m, i) => {
    const body = src.slice(m.index, i + 1 < marks.length ? marks[i + 1].index : src.length);
    const name = m[1] ?? m[2];
    if (!name) reexport = true;
    else fns.set(name, { exported: m[0].startsWith("export"), body });
  });
  return { fns, reexport };
}

test("every exported API handler authenticates or is explicitly public", () => {
  const root = process.cwd();
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const rel of routeFiles(join(root, "app/api")).map((p) => relative(root, p))) {
    const { fns, reexport } = declarations(readFileSync(rel, "utf8"));
    if (reexport) seen.add(`REEXPORT ${rel}`);
    if (reexport && !(`REEXPORT ${rel}` in PUBLIC_ROUTES)) missing.push(`REEXPORT ${rel}`);
    const authHelpers = [...fns].filter(([, f]) => !f.exported && AUTH_CALL.test(f.body)).map(([name]) => name);
    const viaHelper = authHelpers.length ? new RegExp(`\\b(${authHelpers.join("|")})\\s*\\(`) : null;
    for (const [name, f] of fns) {
      if (!f.exported || !/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(name)) continue;
      const key = `${name} ${rel}`;
      seen.add(key);
      if (key in PUBLIC_ROUTES || AUTH_CALL.test(f.body) || viaHelper?.test(f.body)) continue;
      missing.push(key);
    }
  }
  const stale = Object.keys(PUBLIC_ROUTES).filter((k) => !seen.has(k));
  assert.deepEqual(stale, [], `PUBLIC_ROUTES entries with no matching handler: ${stale.join(", ")}`);
  assert.deepEqual(missing, [], `handlers with no auth call (add one, or list them in PUBLIC_ROUTES with a reason): ${missing.join(", ")}`);
});
