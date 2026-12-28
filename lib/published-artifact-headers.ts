/**
 * Response headers for published bundles built from a workspace folder by a job (rows in
 * workspace_publications). Those pages are written by a jailed job a member may have steered,
 * but they are served on the app's origin, where an admin's session cookie applies. The CSP
 * keeps such a page working (inline script/style, its own media/posters/downloads, blob: video)
 * while blocking API calls, external loads, forms, frames, and workers. Same-origin sources are
 * scoped to /artifacts/<code>/ by path, so even same-origin fetches outside the bundle fail.
 * COOP severs the opener link both ways, so the page can't script an app window it opens
 * (or the window that opened it).
 */

const HOST_RE = /^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/** The host the browser used (proxy-forwarded first), or null when it isn't a plain host[:port]. */
export function requestHost(request: Request): string | null {
  const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwarded || request.headers.get("host")?.trim() || "";
  return HOST_RE.test(host) ? host : null;
}

/** CSP for a job-built bundle; `host` null falls back to 'self' (whole origin) for same-origin sources. */
export function jobBundleCsp(code: string, host: string | null): string {
  if (!/^[A-Za-z0-9_-]+$/.test(code)) throw new Error("invalid bundle code");
  // A scheme-less host source matches the page's own scheme (and an http→https upgrade).
  const scope = host ? `${host}/artifacts/${code}/` : "'self'";
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src ${scope} data: blob:`,
    `media-src ${scope} blob:`,
    `connect-src ${scope}`,
    `font-src ${scope} data:`,
    "form-action 'none'",
    `base-uri ${scope}`,
    "frame-ancestors 'self'",
  ].join("; ");
}

export function jobBundleHeaders(code: string, request: Request): Record<string, string> {
  return {
    "Content-Security-Policy": jobBundleCsp(code, requestHost(request)),
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
}
