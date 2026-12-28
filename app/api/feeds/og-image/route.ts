import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { getApiSession } from "@/lib/api-auth";
import { requireFeedsRead } from "@/lib/feeds-auth";
import { validateUrl } from "@/plugins/feeds/lib/security";

type CacheEntry = { image: string | null; at: number };

const OG_CACHE = new Map<string, CacheEntry>();
const OG_CACHE_MAX = 500;
const OG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REDIRECTS = 20;

function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase().split("%")[0];
  if (normalized.startsWith("::ffff:")) {
    return isPrivateAddress(normalized.slice(7));
  }

  if (isIP(normalized) === 4) {
    const [a, b] = normalized.split(".").map(Number);
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }

  return (
    normalized === "::1" ||
    /^f[cd][0-9a-f]{2}:/.test(normalized) ||
    /^fe[89ab][0-9a-f]:/.test(normalized)
  );
}

async function isSafeUrl(targetUrl: string): Promise<boolean> {
  if (!validateUrl(targetUrl).valid) return false;

  try {
    const parsed = new URL(targetUrl);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    if (hostname.toLowerCase().endsWith(".onion")) return false;
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every(({ address }) => !isPrivateAddress(address));
  } catch {
    return false;
  }
}

async function fetchPage(targetUrl: string, signal: AbortSignal): Promise<Response | null> {
  let currentUrl = targetUrl;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    if (!(await isSafeUrl(currentUrl))) return null;
    const response = await fetch(currentUrl, {
      headers: {
        // Some sites gate metadata behind a browser-like UA.
        "User-Agent": "Mozilla/5.0 (compatible; StrangerAgents/1.0; +https://github.com/strangerstudios/agents)",
        Accept: "text/html,application/xhtml+xml",
      },
      redirect: "manual",
      signal,
    });

    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) return response;
    currentUrl = new URL(location, currentUrl).toString();
  }

  return null;
}

// Meta content is HTML-escaped, so query separators arrive as &amp; and would
// otherwise be preserved literally by the URL constructor.
function decodeEntities(value: string): string {
  return value
    .replace(/&(?:amp|#0*38);/gi, "&")
    .replace(/&(?:quot|#0*34);/gi, '"')
    .replace(/&(?:apos|#0*39);/gi, "'")
    .replace(/&(?:lt|#0*60);/gi, "<")
    .replace(/&(?:gt|#0*62);/gi, ">");
}

function pickMeta(html: string, property: string): string | null {
  const attrPattern = `(?:property|name)\\s*=\\s*["']${property}["']`;
  const re = new RegExp(
    `<meta[^>]*${attrPattern}[^>]*content\\s*=\\s*["']([^"']+)["']` +
      `|<meta[^>]*content\\s*=\\s*["']([^"']+)["'][^>]*${attrPattern}`,
    "i",
  );
  const match = html.match(re);
  if (!match) return null;
  return (match[1] || match[2] || "").trim() || null;
}

async function fetchOgImage(targetUrl: string): Promise<string | null> {
  const cached = OG_CACHE.get(targetUrl);
  if (cached && Date.now() - cached.at < OG_CACHE_TTL_MS) return cached.image;

  let image: string | null = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);

  try {
    const response = await fetchPage(targetUrl, controller.signal);
    if (response?.ok && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let total = 0;
      let html = "";
      while (total < 262_144) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        html += decoder.decode(value, { stream: true });
        if (html.includes("</head>")) break;
      }
      try {
        await reader.cancel();
      } catch {}

      const candidate =
        pickMeta(html, "og:image:secure_url") ||
        pickMeta(html, "og:image") ||
        pickMeta(html, "twitter:image") ||
        pickMeta(html, "twitter:image:src");
      if (candidate) {
        try {
          image = new URL(decodeEntities(candidate), response.url || targetUrl).toString();
        } catch {}
      }
    }
  } catch {
    image = null;
  } finally {
    clearTimeout(timer);
  }

  if (OG_CACHE.size >= OG_CACHE_MAX) {
    // Drop the oldest entry. Map preserves insertion order.
    const firstKey = OG_CACHE.keys().next().value;
    if (firstKey !== undefined) OG_CACHE.delete(firstKey);
  }
  OG_CACHE.set(targetUrl, { image, at: Date.now() });
  return image;
}

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireFeedsRead(session);
  if (denied) return denied;

  const targetUrl = new URL(request.url).searchParams.get("url");
  if (!targetUrl || !(await isSafeUrl(targetUrl))) {
    return Response.json({ error: "Missing or invalid ?url=<encoded>" }, { status: 400 });
  }

  return Response.json({ image: await fetchOgImage(targetUrl) });
}
