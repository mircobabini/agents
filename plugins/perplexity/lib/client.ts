/**
 * Perplexity HTTP client.
 *
 * Singleton with lazy init. Reads `PERPLEXITY_API_KEY` from process.env on
 * first call and caches the resolved key. Normalizes Perplexity's HTTP errors
 * into a typed `PerplexityError` so callers can branch on `code` without
 * parsing strings.
 *
 * Endpoint used:
 *   POST /chat/completions  — Sonar online model; returns a synthesized
 *                             answer plus the sources it cited.
 *
 * Each request gets a 60s timeout. 5xx and 429 surface as typed errors with
 * the original status preserved on `err.status`, so callers can implement
 * retry/back-off where it makes sense.
 */

const DEFAULT_BASE_URL = "https://api.perplexity.ai";
const DEFAULT_TIMEOUT_MS = 60_000;

export type PerplexityErrorCode =
  | "MISSING_API_KEY"
  | "AUTH"
  | "RATE_LIMIT"
  | "NETWORK"
  | "HTTP"
  | "BAD_RESPONSE";

export class PerplexityError extends Error {
  code: PerplexityErrorCode;
  status?: number;
  constructor(message: string, code: PerplexityErrorCode, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export type PerplexityClient = {
  /** POST a JSON body to a Perplexity path and return the parsed response. */
  post<TReq, TRes>(path: string, body: TReq): Promise<TRes>;
};

let cachedClient: PerplexityClient | null = null;

function readApiKey(): string {
  const key = process.env.PERPLEXITY_API_KEY;
  if (!key) {
    throw new PerplexityError(
      "PERPLEXITY_API_KEY is not set in the process environment",
      "MISSING_API_KEY",
    );
  }
  return key;
}

function baseUrl(): string {
  return process.env.PERPLEXITY_BASE_URL || DEFAULT_BASE_URL;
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
    throw new PerplexityError(`network error: ${msg}`, "NETWORK");
  }

  if (response.status === 401 || response.status === 403) {
    throw new PerplexityError(
      `Perplexity auth failed (HTTP ${response.status})`,
      "AUTH",
      response.status,
    );
  }
  if (response.status === 429) {
    throw new PerplexityError(
      "Perplexity rate limit hit (HTTP 429)",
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
    throw new PerplexityError(
      `Perplexity HTTP ${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`,
      "HTTP",
      response.status,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new PerplexityError(`could not parse JSON: ${msg}`, "BAD_RESPONSE");
  }
  return payload as TRes;
}

/**
 * Get the singleton client. Lazy-resolves `PERPLEXITY_API_KEY` on first call;
 * throws `MISSING_API_KEY` if unset. Reuse the returned client for the rest
 * of the process — it has no per-call state.
 */
export function getPerplexityClient(): PerplexityClient {
  if (cachedClient) return cachedClient;
  const apiKey = readApiKey();
  cachedClient = {
    post: <TReq, TRes>(path: string, body: TReq) =>
      postJson<TReq, TRes>(path, body, apiKey),
  };
  return cachedClient;
}
