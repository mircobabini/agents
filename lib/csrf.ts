/**
 * CSRF guard for cookie-authenticated API mutations.
 *
 * Browsers send Origin on every mutation (cross-site and same-origin), so a
 * cookie-authenticated mutation whose Origin/Referer doesn't match the app
 * host came from another site. Requests without the session cookie — Bearer
 * API keys, server-to-server webhooks — have no session credential to fake.
 */
export const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const configuredHost = (() => {
  try {
    return process.env.STRANGER_AGENTS_URL ? new URL(process.env.STRANGER_AGENTS_URL).host : null;
  } catch {
    return null;
  }
})();

export function sameOriginMutation(
  method: string,
  hasSessionCookie: boolean,
  headers: { get(name: string): string | null },
): boolean {
  if (SAFE_METHODS.has(method)) return true;
  if (!hasSessionCookie) return true; // no cookie credentials in play

  // x-forwarded-host can be a comma list behind chained proxies; the
  // configured app URL is a valid expected host too (a proxy may send the
  // upstream host instead of the original).
  const forwarded = (headers.get("x-forwarded-host") || "").split(",")[0].trim();
  const expectedHosts = new Set(
    [forwarded, headers.get("host"), configuredHost]
      .filter(Boolean)
      .map((h) => (h as string).toLowerCase()),
  );

  const source = headers.get("origin") || headers.get("referer");
  if (!source) return false;

  try {
    return expectedHosts.has(new URL(source).host.toLowerCase());
  } catch {
    return false;
  }
}
