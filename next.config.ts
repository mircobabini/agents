import { execSync } from "node:child_process";
import type { NextConfig } from "next";

function readGitValue(command: string, fallback: string) {
  try {
    return execSync(command, { encoding: "utf8" }).trim() || fallback;
  } catch {
    return fallback;
  }
}

const buildTimestamp = new Date().toISOString();
const buildSha = process.env.BUILD_SHA || readGitValue("git rev-parse --short HEAD", "unknown");
const buildShaFull = process.env.BUILD_SHA_FULL || readGitValue("git rev-parse HEAD", "unknown");
const buildBranch = process.env.BUILD_BRANCH || readGitValue("git rev-parse --abbrev-ref HEAD", "unknown");
const appRoot = process.cwd();

// Dev-mode allowed origins. Comma-separate in STRANGER_AGENTS_DEV_ORIGINS to list
// additional hostnames/IPs Next should accept during `next dev` — e.g. your
// Tailscale IP, a LAN hostname, or a public staging domain. Empty means
// "localhost only" which is Next's default.
const devOrigins = (process.env.STRANGER_AGENTS_DEV_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  allowedDevOrigins: devOrigins,
  outputFileTracingRoot: appRoot,
  serverExternalPackages: ["better-sqlite3", "playwright-core"],
  experimental: {
    // Match lib/published-artifacts-storage MAX_BUNDLE_BYTES (Next default is 10MB).
    proxyClientMaxBodySize: (process.env.PUBLISHED_ARTIFACT_MAX_BYTES?.trim() || "20mb") as `${number}mb`,
  },
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [
          {
            key: "Content-Type",
            value: "application/javascript; charset=utf-8",
          },
          {
            key: "Cache-Control",
            value: "no-cache, no-store, must-revalidate",
          },
        ],
      },
    ];
  },
  turbopack: {
    root: appRoot,
  },
  env: {
    NEXT_PUBLIC_BUILD_TIMESTAMP: buildTimestamp,
    NEXT_PUBLIC_BUILD_SHA: buildSha,
    NEXT_PUBLIC_BUILD_SHA_FULL: buildShaFull,
    NEXT_PUBLIC_BUILD_BRANCH: buildBranch,
  },
};

export default nextConfig;
