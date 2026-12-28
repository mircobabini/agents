/**
 * Public viewer for published artifact bundles.
 *
 *  /artifacts/<code>              → root file (HTML), with <base href="…/"> injected
 *  /artifacts/<code>/             → same (Next normalizes trailing slash)
 *  /artifacts/<code>/<sub-path>   → that file with appropriate Content-Type
 *  /artifacts/<code>?raw=1        → root file as text/plain
 *
 * Visibility gating is enforced on every file in the bundle — there is no
 * static-asset fast path. Private bundles 302 anonymous requests to /login
 * without bypassing the protected-bundle visibility check.
 */
import { NextResponse } from "next/server";
import { closeSync, statSync } from "node:fs";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { appConfig } from "@/config/app";
import {
  getDb,
  getPublishedArtifact,
  incrementPublishedArtifactViewCount,
} from "@/lib/db";
import { getApiSession } from "@/lib/api-auth";
import { jobBundleHeaders } from "@/lib/published-artifact-headers";
import { isWorkspacePublication } from "@/lib/publish-dir";
import {
  bundleFileExists,
  injectBaseHref,
  injectFrameHelper,
  mimeForPath,
  readBundleFile,
  openBundleFile,
  streamBundleFd,
  resolveBundlePath,
} from "@/lib/published-artifacts-storage";

export const dynamic = "force-dynamic";

/**
 * Zero-copy Buffer → BodyInit-friendly view. @types/node 22's
 * Uint8Array<ArrayBufferLike> generic doesn't satisfy Next's BodyInit
 * union, so we cast through unknown after rewrapping the same memory.
 */
function asBody(buf: Buffer): BodyInit {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) as unknown as BodyInit;
}

/** Parse a single `bytes=` Range header against a file size; null = serve whole file, "bad" = 416. */
function parseRange(header: string | null, size: number): { start: number; end: number } | null | "bad" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "bad";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "bad";
  return { start, end };
}

/**
 * Sent on every response this route serves, whatever the file type, sub-path,
 * or status: CSP sandbox puts any document (HTML, SVG, XML, a child page the
 * root links to) in an opaque origin, so it can't touch the viewer's session
 * cookie, localStorage, or same-origin APIs. CSP is ignored on non-document
 * responses, so images, scripts, and media are unaffected. Sandbox flags stay
 * generous so published artifacts keep working; none of them restore
 * same-origin access.
 *
 * Because a sandboxed document's own asset requests are cross-site, private
 * bundles can't rely on the SameSite=Lax session cookie for their assets —
 * every HTML document gets a short-lived HMAC asset token in its <base href>
 * instead (see assetToken).
 *
 * No frame-ancestors: the sandboxed page's origin is opaque, so 'self' would
 * block a bundle from framing its own pages.
 */
function artifactSecurityHeaders(): Record<string, string> {
  return {
    "Content-Security-Policy":
      "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads",
    "X-Content-Type-Options": "nosniff",
  };
}

/** Adds the job-bundle lockdown; both CSPs are sent as separate policies so each is enforced. */
function withLockdown(base: Record<string, string>, lockdown: Record<string, string>): Record<string, string> {
  const csp = [base["Content-Security-Policy"], lockdown["Content-Security-Policy"]].filter(Boolean).join(", ");
  return { ...base, ...lockdown, ...(csp ? { "Content-Security-Policy": csp } : {}) };
}

/**
 * CORS-open assets so opaque-origin bundle documents can load module scripts,
 * fonts, and fetch()'d data: public bundles, and private-bundle requests that
 * came in on the asset-token lane (the token already grants the read; a
 * cookie-only request never gets this, so no other site can read it).
 */
function openAssetHeaders(): Record<string, string> {
  return { "Access-Control-Allow-Origin": "*" };
}

// 10-minute HMAC windows so a leaked asset token doesn't outlive a viewing
// session. The token only unlocks files of one bundle and is embedded in HTML
// that was already served to an authenticated viewer.
const ASSET_TOKEN_WINDOW_MS = 10 * 60 * 1000;

function assetToken(code: string, when = Date.now()): string {
  const windowId = Math.floor(when / ASSET_TOKEN_WINDOW_MS);
  return createHmac("sha256", appConfig.jwtSecret)
    .update(`artifact-assets:${code}:${windowId}`)
    .digest("hex")
    .slice(0, 32);
}

function assetTokenValid(code: string, token: string): boolean {
  const now = Date.now();
  for (const when of [now, now - ASSET_TOKEN_WINDOW_MS]) {
    const expected = assetToken(code, when);
    const a = Buffer.from(token);
    const b = Buffer.from(expected);
    if (a.length === b.length && timingSafeEqual(a, b)) return true;
  }
  return false;
}

/**
 * Cache policy for a public bundle file. HTML revalidates on every load (cheap 304 via the
 * validators below) so a republished bundle shows up at once; assets with a version query
 * (?v=, ?ver=, ?version=) cache for a day (no longer, since the route ignores the value and a
 * bundle can be republished without a bump, made private, or deleted); other assets cache
 * briefly and refresh in the background.
 */
function publicCacheControl(mime: string, url: URL, raw: boolean): string {
  if (raw || mime.startsWith("text/html")) return "public, no-cache";
  if (["v", "ver", "version"].some((k) => url.searchParams.has(k))) return "public, max-age=86400";
  return "public, max-age=300, stale-while-revalidate=86400";
}

// HTML is rewritten on the way out (base href and more), so its validator also changes when the app restarts.
const BOOT_STAMP = Date.now().toString(36);

/** Weak validator from size, mtime and the bundle's last update, so a quick same-size rewrite still changes it. */
function fileEtag(stat: { size: number; mtimeMs: number }, updatedAt: string, html: boolean): string {
  const rev = createHash("sha1").update(updatedAt).digest("hex").slice(0, 8);
  return `W/"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}-${rev}${html ? "-" + BOOT_STAMP : ""}"`;
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const bare = etag.replace(/^W\//, "");
  return header.split(",").some((t) => { const v = t.trim(); return v === "*" || v.replace(/^W\//, "") === bare; });
}

function buildLoginRedirect(target: string): Response {
  // The configured app URL, never forwarded headers: a spoofed X-Forwarded-Host
  // must not turn this into an open redirect.
  const base = appConfig.url.replace(/\/+$/, "");
  return NextResponse.redirect(`${base}/login?next=${encodeURIComponent(target)}`);
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ code: string; path?: string[] }> },
) {
  const { code, path } = await params;
  const url = new URL(request.url);
  const raw = url.searchParams.get("raw") === "1";

  // Sandbox asset-token lane: the private bundle's root HTML carries a base
  // href like /artifacts/<code>/@t=<token>/ so its sandboxed (opaque-origin)
  // document can load its own assets without the session cookie. The token
  // segment is consumed here and never treated as a bundle path.
  let subPath = path ?? [];
  let pathToken: string | null = null;
  const tokenMatch = /^@t=([0-9a-f]+)$/.exec(subPath[0] || "");
  if (tokenMatch) {
    pathToken = tokenMatch[1];
    subPath = subPath.slice(1);
  }

  const row = getPublishedArtifact(code);
  if (!row) {
    return new NextResponse("Not found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...artifactSecurityHeaders() },
    });
  }

  // Auth: every file in a private bundle goes through here, so the lockdown
  // is automatic. Public bundles still flow through, just without a check.
  const tokenOk = row.visibility === "private" && pathToken ? assetTokenValid(code, pathToken) : false;
  if (row.visibility === "private") {
    const session = tokenOk ? null : await getApiSession(request);
    if (!session && !tokenOk) {
      const requestedPath = subPath.length > 0 ? subPath.join("/") : "";
      const target = requestedPath
        ? `/artifacts/${code}/${requestedPath}`
        : `/artifacts/${code}`;
      return buildLoginRedirect(target);
    }
  }

  // Resolve the file: root_path when no sub-path, the requested path otherwise.
  const isRoot = subPath.length === 0;
  const relPath = isRoot ? row.root_path : subPath.join("/");

  let absPath: string;
  try {
    absPath = resolveBundlePath(code, relPath);
  } catch {
    return new NextResponse("Bad path", { status: 400, headers: artifactSecurityHeaders() });
  }

  if (!bundleFileExists(code, relPath)) {
    return new NextResponse("Not found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...artifactSecurityHeaders() },
    });
  }

  // Fire-and-forget view-count bump on the root view only (don't double-count
  // every asset request).
  if (isRoot) {
    try { incrementPublishedArtifactViewCount(code); } catch { /* ignore */ }
  }

  // A published bundle is handed to a named recipient; it is not a page that
  // should surface in search results, and nothing else on this route keeps it
  // out of an index. Set for both visibilities: a private bundle is not
  // crawlable anyway, and one rule is one less thing to reason about. This is
  // a crawling directive, not access control.
  const robotsTag = "noindex";
  const corsOpen = row.visibility === "public" || tokenOk;

  const stat = statSync(absPath);
  const mime = mimeForPath(relPath);
  const isPublic = row.visibility === "public";
  const cacheControl = isPublic ? publicCacheControl(mime, url, raw && isRoot) : "private, no-store";
  // Validators only for public files: private HTML carries a time-limited asset token, and no-store never revalidates.
  const validators: Record<string, string> = isPublic
    ? { ETag: fileEtag(stat, String(row.updated_at ?? ""), mime.startsWith("text/html") && !(raw && isRoot)) }
    : {};
  // Job-built bundles (job-written HTML on the app's origin) get a locked-down CSP on every file.
  // Uploaded bundles keep their existing behavior.
  const lockdown = isWorkspacePublication(getDb(), code) ? jobBundleHeaders(code, request) : {};

  if (isPublic && !request.headers.get("range") && etagMatches(request.headers.get("if-none-match"), validators.ETag)) {
    return new NextResponse(null, {
      status: 304,
      headers: {
        ...validators,
        "Cache-Control": cacheControl,
        "X-Robots-Tag": robotsTag,
        ...(corsOpen && !mime.startsWith("text/html") ? openAssetHeaders() : null),
        ...withLockdown(artifactSecurityHeaders(), lockdown),
      },
    });
  }

  if (raw && isRoot) {
    const data = readBundleFile(code, relPath);
    return new NextResponse(asBody(data), {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": String(stat.size),
        "Cache-Control": cacheControl,
        ...validators,
        "X-Robots-Tag": robotsTag,
        ...withLockdown(artifactSecurityHeaders(), lockdown),
      },
    });
  }

  // Inject <base href> into every HTML document so relative URLs resolve
  // against the bundle (the root against /artifacts/<code>/, a child against
  // its own directory) regardless of trailing-slash behavior or how the page
  // was reached. Private bundles' sandboxed documents can't send the Lax
  // cookie on asset requests, so their base carries a short-lived token lane.
  if (mime.startsWith("text/html") && !request.headers.get("range")) {
    const lane = row.visibility === "private"
      ? `/artifacts/${code}/@t=${assetToken(code)}/`
      : `/artifacts/${code}/`;
    const dir = isRoot ? "" : subPath.slice(0, -1).map(encodeURIComponent).join("/");
    const baseHref = dir ? `${lane}${dir}/` : lane;
    const html = injectFrameHelper(injectBaseHref(readBundleFile(code, relPath).toString("utf-8"), baseHref));
    const buf = Buffer.from(html, "utf-8");
    return new NextResponse(asBody(buf), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(buf.length),
        "Cache-Control": cacheControl,
        ...validators,
        "X-Robots-Tag": robotsTag,
        ...withLockdown(artifactSecurityHeaders(), lockdown),
      },
    });
  }

  // Byte ranges let Safari/iOS play <video>/<audio> inline; they refuse media served without 206.
  // One fd for the size and the bytes, so an upload replacing the file can't mismatch them.
  const file = openBundleFile(code, relPath);
  const range = parseRange(request.headers.get("range"), file.size);
  if (range === "bad") {
    closeSync(file.fd);
    return new NextResponse(null, {
      status: 416,
      headers: {
        "Content-Range": `bytes */${file.size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheControl,
        "X-Robots-Tag": robotsTag,
        ...withLockdown(artifactSecurityHeaders(), lockdown),
      },
    });
  }
  if (range) {
    return new NextResponse(streamBundleFd(file.fd, range.start, range.end), {
      status: 206,
      headers: {
        "Content-Type": mime,
        "Content-Length": String(range.end - range.start + 1),
        "Content-Range": `bytes ${range.start}-${range.end}/${file.size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheControl,
        // Ranged HTML skips the base-href rewrite, so it gets no validator.
        ...(mime.startsWith("text/html") ? null : validators),
        "X-Robots-Tag": robotsTag,
        ...(corsOpen ? openAssetHeaders() : null),
        ...withLockdown(artifactSecurityHeaders(), lockdown),
      },
    });
  }

  return new NextResponse(streamBundleFd(file.fd, 0, file.size - 1), {
    status: 200,
    headers: {
      ...(corsOpen ? openAssetHeaders() : null),
      "Content-Type": mime,
      "Content-Length": String(file.size),
      "Accept-Ranges": "bytes",
      "Cache-Control": cacheControl,
      ...validators,
      "X-Robots-Tag": robotsTag,
      ...withLockdown(artifactSecurityHeaders(), lockdown),
    },
  });
}
