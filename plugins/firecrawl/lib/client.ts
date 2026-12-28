/**
 * Firecrawl HTTP client.
 *
 * Singleton with lazy init. Reads `FIRECRAWL_API_KEY` from process.env on
 * first call and caches the resolved key. Normalizes Firecrawl's HTTP errors
 * into a typed `FirecrawlError` so callers can branch on `code` without
 * parsing strings.
 *
 * Endpoints used:
 *   POST /v2/scrape   — single-URL extraction (markdown / html / metadata / links)
 *   POST /v2/search   — web search with optional content hydration
 *   POST /v2/map      — site URL discovery
 *
 * Each request gets a 60s timeout. 5xx and 429 surface as typed errors with
 * the original status preserved on `err.status`, so callers can implement
 * retry/back-off where it makes sense.
 */

const DEFAULT_BASE_URL = "https://api.firecrawl.dev";
const DEFAULT_TIMEOUT_MS = 60_000;

export type FirecrawlErrorCode =
  | "MISSING_API_KEY"
  | "AUTH"
  | "RATE_LIMIT"
  | "NETWORK"
  | "HTTP"
  | "BAD_RESPONSE";

export class FirecrawlError extends Error {
  code: FirecrawlErrorCode;
  status?: number;
  constructor(message: string, code: FirecrawlErrorCode, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export type FirecrawlClient = {
  /** POST a JSON body to a Firecrawl path under /v2 and return the parsed response. */
  post<TReq, TRes>(path: string, body: TReq): Promise<TRes>;
};

let cachedClient: FirecrawlClient | null = null;

function readApiKey(): string {
  const key = process.env.FIRECRAWL_API_KEY;
  if (!key) {
    throw new FirecrawlError(
      "FIRECRAWL_API_KEY is not set in the process environment",
      "MISSING_API_KEY",
    );
  }
  return key;
}

function baseUrl(): string {
  return process.env.FIRECRAWL_BASE_URL || DEFAULT_BASE_URL;
}

async function postJson<TReq, TRes>(
  path: string,
  body: TReq,
  apiKey: string,
): Promise<TRes> {
  const url = `${baseUrl()}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new FirecrawlError(`network error: ${msg}`, "NETWORK");
  }

  if (response.status === 401 || response.status === 403) {
    throw new FirecrawlError(
      `Firecrawl auth failed (HTTP ${response.status})`,
      "AUTH",
      response.status,
    );
  }
  if (response.status === 429) {
    throw new FirecrawlError(
      "Firecrawl rate limit hit (HTTP 429)",
      "RATE_LIMIT",
      429,
    );
  }
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.text()).slice(0, 400);
    } catch {
      /* ignore */
    }
    throw new FirecrawlError(
      `Firecrawl HTTP ${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`,
      "HTTP",
      response.status,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new FirecrawlError(`could not parse JSON: ${msg}`, "BAD_RESPONSE");
  }
  return payload as TRes;
}

/**
 * Get the singleton client. Lazy-resolves `FIRECRAWL_API_KEY` on first call;
 * throws `MISSING_API_KEY` if unset. Reuse the returned client for the rest
 * of the process — it has no per-call state.
 */
export function getFirecrawlClient(): FirecrawlClient {
  if (cachedClient) return cachedClient;
  const apiKey = readApiKey();
  cachedClient = {
    post: <TReq, TRes>(path: string, body: TReq) =>
      postJson<TReq, TRes>(path, body, apiKey),
  };
  return cachedClient;
}
