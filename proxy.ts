import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { appConfig } from "@/config/app";
import { sameOriginMutation } from "@/lib/csrf";
import { SESSION_COOKIE } from "@/lib/session-cookie";

const COOKIE_NAME = SESSION_COOKIE;
const JWT_SECRET = new TextEncoder().encode(appConfig.jwtSecret);

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (!sameOriginMutation(request.method, Boolean(request.cookies.get(COOKIE_NAME)?.value), request.headers)) {
    return NextResponse.json(
      { error: "Cross-site request rejected" },
      { status: 403 },
    );
  }

  // Public routes — no auth required
  if (
    pathname.startsWith("/login") ||
    pathname.startsWith("/api/auth/") ||
    pathname.startsWith("/api/models") ||
    pathname.startsWith("/api/plugins/voices") ||
    // Session panes' GitHub proxy: loopback-only (server.mjs) and keyed per session; the route owns its auth.
    pathname.startsWith("/api/github-proxy/") ||
    // Session panes' personal-connection proxy: the same loopback stamp and per-pane key.
    pathname.startsWith("/api/connection-proxy/") ||
    // Plugin API routes under /public/ own their auth (webhooks with HMAC
    // signatures, health probes): the generic dispatcher documents that
    // handlers own their gating; this prefix makes that reachable without
    // a session for integrations that cannot carry one.
    /^\/api\/plugins\/[^/]+\/public(\/|$)/.test(pathname) ||
    // /artifacts/<code>(/<sub-path>) viewer is public-or-gated based on
    // the row's visibility column — the route handler does its own auth
    // check on every file in a protected static bundle.
    /^\/artifacts\/[^/]+(?:\/.*)?$/.test(pathname) ||
    pathname.startsWith("/_next/") ||
    pathname === "/favicon.ico" ||
    pathname === "/favicon.svg" ||
    pathname === "/manifest.webmanifest" ||
    // Service worker must be a public static asset — otherwise browsers
    // get a 307→/login on the SW update check, which breaks registration
    // and stalls the tab loading indicator.
    pathname === "/sw.js" ||
    pathname.startsWith("/audio/") ||
    pathname.startsWith("/icons/") ||
    pathname.startsWith("/branding/")
  ) {
    return NextResponse.next();
  }

  // Check Bearer token first (API key or JWT) for API routes
  const authHeader = request.headers.get("Authorization");
  if (pathname.startsWith("/api/") && authHeader?.startsWith("Bearer ")) {
    const bearer = authHeader.slice(7).trim();

    // JWT bearer — verify it
    if (bearer.includes(".")) {
      try {
        await jwtVerify(bearer, JWT_SECRET);
        return NextResponse.next();
      } catch {
        return NextResponse.json({ error: "Invalid bearer token" }, { status: 401 });
      }
    }

    // API key (fg_ prefix) — let it through to the route handler which validates
    // the hash against the DB (Edge runtime can't access SQLite)
    if (bearer.startsWith("fg_")) {
      return NextResponse.next();
    }
  }

  // Check session cookie
  const token = request.cookies.get(COOKIE_NAME)?.value;

  if (!token) {
    // API routes get 401, pages get redirected to login
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }
    return NextResponse.redirect(new URL("/login", request.url));
  }

  try {
    await jwtVerify(token, JWT_SECRET);
    return NextResponse.next();
  } catch {
    // Invalid/expired token
    if (pathname.startsWith("/api/")) {
      const response = NextResponse.json({ error: "Invalid session" }, { status: 401 });
      response.cookies.delete(COOKIE_NAME);
      return response;
    }
    const response = NextResponse.redirect(new URL("/login", request.url));
    response.cookies.delete(COOKIE_NAME);
    return response;
  }
}

export const config = {
  matcher: [
    // All paths except static files and the upload routes whose bodies the proxy would
    // buffer and truncate at proxyClientMaxBodySize: bundle-file uploads, chat
    // attachments, and chunked recording uploads (all check CSRF + auth themselves).
    "/((?!_next/static|_next/image|favicon\\.ico|favicon\\.svg|manifest\\.webmanifest|icons/|branding/|api/published-artifacts/[^/]+/files/|api/threads/[^/]+/attachments$|api/threads/[^/]+/recording-uploads$|api/threads/[^/]+/recording-uploads/[^/]+$).*)",
  ],
};
