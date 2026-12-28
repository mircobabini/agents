import { createHmac, randomBytes } from "node:crypto";

/**
 * RFC 3986 percent-encoding required for OAuth 1.0a signature base strings.
 */
export function percentEncode(value) {
  return encodeURIComponent(String(value ?? "")).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Build an OAuth 1.0a HMAC-SHA1 Authorization header for an X API request.
 * Query parameters on `url` are included in the signature base string; JSON
 * request bodies are excluded per RFC 5849 §3.4.1.3.1.
 */
export function buildOAuth1Header({
  method,
  url,
  apiKey,
  apiSecret,
  accessToken,
  accessTokenSecret,
  nonce = randomBytes(16).toString("hex"),
  timestamp = String(Math.floor(Date.now() / 1000)),
}) {
  const parsed = new URL(url);
  const baseUrl = `${parsed.origin}${parsed.pathname}`;

  const oauthParams = {
    oauth_consumer_key: apiKey,
    oauth_nonce: nonce,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(timestamp),
    oauth_token: accessToken,
    oauth_version: "1.0",
  };

  const pairs = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    pairs.push([percentEncode(k), percentEncode(v)]);
  }
  for (const [k, v] of Object.entries(oauthParams)) {
    pairs.push([percentEncode(k), percentEncode(v)]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));

  const paramString = pairs.map(([k, v]) => `${k}=${v}`).join("&");
  const baseString = [
    String(method || "GET").toUpperCase(),
    percentEncode(baseUrl),
    percentEncode(paramString),
  ].join("&");

  const signingKey = `${percentEncode(apiSecret)}&${percentEncode(accessTokenSecret)}`;
  const signature = createHmac("sha1", signingKey).update(baseString).digest("base64");

  const headerParams = { ...oauthParams, oauth_signature: signature };
  const serialized = Object.keys(headerParams)
    .sort()
    .map((k) => `${percentEncode(k)}="${percentEncode(headerParams[k])}"`)
    .join(", ");

  return `OAuth ${serialized}`;
}

export function buildAuthHeader(auth, { method, url }) {
  if (!auth) throw new Error("X authentication credentials missing");
  if (auth.mode === "oauth1") {
    return buildOAuth1Header({
      method,
      url,
      apiKey: auth.apiKey,
      apiSecret: auth.apiSecret,
      accessToken: auth.accessToken,
      accessTokenSecret: auth.accessTokenSecret,
    });
  }
  if (auth.mode === "oauth2") {
    return `Bearer ${auth.bearerToken}`;
  }
  throw new Error(`Unsupported X auth mode: ${auth.mode}`);
}
