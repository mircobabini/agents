/**
 * Operator-registered external apps shown under the left-rail "Apps" hub.
 *
 * Security model: every app MUST run on a separate origin from Stranger Agents
 * (Tailscale HTTPS origin or per-app public subdomain). Same-origin entries are
 * rejected so an XSS bug inside an app can never call /api/* or /api/pty.
 */
import fs from "node:fs";
import path from "node:path";

export type AppStatus = "online" | "offline" | "unknown";

export type AppConfigEntry = {
  id: string;
  name: string;
  description: string;
  url: string;
  origin: string;
  healthUrl?: string;
  icon: string;
  category: string;
  allowedRoles: string[];
  embed: boolean;
  pinnedToRail: boolean;
};

export type ClientAppEntry = Omit<AppConfigEntry, "healthUrl"> & {
  status: AppStatus;
};

export type LoadAppsOptions = {
  configPath?: string;
  hostOrigins?: string[];
};

const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

type RawCache = { mtimeMs: number; size: number; items: unknown[] | null };
const fileCache = new Map<string, RawCache>();

function normalizeOrigin(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(String(raw).trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function requestHostOrigins(request: Request, appUrl?: string): string[] {
  const out = new Set<string>();
  const configured = normalizeOrigin(appUrl);
  if (configured) out.add(configured);
  try {
    const reqOrigin = normalizeOrigin(new URL(request.url).origin);
    if (reqOrigin) out.add(reqOrigin);
  } catch {
    // ignore malformed request.url
  }
  const hostHeader = (request.headers.get("x-forwarded-host") || request.headers.get("host") || "").split(",")[0]?.trim();
  if (hostHeader && /^[A-Za-z0-9._:[\]-]+$/.test(hostHeader)) {
    const h = hostHeader.toLowerCase();
    out.add(`http://${h}`);
    out.add(`https://${h}`);
  }
  return [...out];
}

export function validateAppOrigin(rawUrl: string, disallowedOrigins: Set<string>): { url: string; origin: string } | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const origin = parsed.origin.toLowerCase();
  if (disallowedOrigins.has(origin)) return null;
  return { url: parsed.href, origin };
}

export function validateHealthUrl(rawUrl: string, appOrigin: string): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const origin = parsed.origin.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(host) || origin === appOrigin.toLowerCase()) {
    return parsed.href;
  }
  return null;
}

function readRawAppsFile(configPath: string): unknown[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(configPath);
  } catch {
    fileCache.delete(configPath);
    return [];
  }
  const cached = fileCache.get(configPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.items ?? [];
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const items = Array.isArray(parsed) ? parsed : null;
    if (!items) {
      console.warn(`[apps] ${configPath} must contain a JSON array`);
      fileCache.set(configPath, { mtimeMs: stat.mtimeMs, size: stat.size, items: [] });
      return [];
    }
    fileCache.set(configPath, { mtimeMs: stat.mtimeMs, size: stat.size, items });
    return items;
  } catch (err) {
    console.warn(`[apps] Failed to parse ${configPath}:`, err instanceof Error ? err.message : String(err));
    fileCache.set(configPath, { mtimeMs: stat.mtimeMs, size: stat.size, items: [] });
    return [];
  }
}

export function loadAppsConfig(opts: LoadAppsOptions = {}): AppConfigEntry[] {
  const configPath = opts.configPath ?? path.join(process.cwd(), "config", "apps.json");
  const rawItems = readRawAppsFile(configPath);
  if (rawItems.length === 0) return [];

  const disallowed = new Set<string>();
  const envOrigin = normalizeOrigin(process.env.STRANGER_AGENTS_URL);
  if (envOrigin) disallowed.add(envOrigin);
  for (const h of opts.hostOrigins ?? []) {
    const norm = normalizeOrigin(h);
    if (norm) disallowed.add(norm);
  }

  const seenIds = new Set<string>();
  const entries: AppConfigEntry[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!APP_ID_RE.test(id)) {
      console.warn(`[apps] Skipping app with invalid id: ${JSON.stringify(obj.id)}`);
      continue;
    }
    if (seenIds.has(id)) {
      console.warn(`[apps] Skipping duplicate app id: ${id}`);
      continue;
    }
    if (!name) {
      console.warn(`[apps] Skipping app "${id}" with missing name`);
      continue;
    }
    const validated = validateAppOrigin(typeof obj.url === "string" ? obj.url : "", disallowed);
    if (!validated) {
      console.warn(`[apps] Skipping app "${id}": url must be http(s) on a separate origin from Stranger Agents`);
      continue;
    }
    const healthRaw = typeof obj.healthUrl === "string" ? obj.healthUrl.trim() : "";
    let healthUrl: string | undefined;
    if (healthRaw) {
      const checkedHealth = validateHealthUrl(healthRaw, validated.origin);
      if (checkedHealth) healthUrl = checkedHealth;
      else console.warn(`[apps] Ignoring invalid/cross-host healthUrl for app "${id}"`);
    }
    const allowedRoles = Array.isArray(obj.allowedRoles)
      ? obj.allowedRoles.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim())
      : ["admin"];
    seenIds.add(id);
    entries.push({
      id,
      name,
      description: typeof obj.description === "string" ? obj.description.trim() : "",
      url: validated.url,
      origin: validated.origin,
      ...(healthUrl ? { healthUrl } : {}),
      icon: typeof obj.icon === "string" && obj.icon.trim() ? obj.icon.trim() : "apps",
      category: typeof obj.category === "string" && obj.category.trim() ? obj.category.trim() : "App",
      allowedRoles: allowedRoles.length > 0 ? allowedRoles : ["admin"],
      embed: obj.embed !== false,
      pinnedToRail: obj.pinnedToRail === true,
    });
  }
  return entries;
}

export function listAppsForRole(role: string, opts: LoadAppsOptions = {}): AppConfigEntry[] {
  return loadAppsConfig(opts).filter((entry) => role === "admin" || entry.allowedRoles.includes(role));
}

export function toClientApp(entry: AppConfigEntry, status: AppStatus = "unknown"): ClientAppEntry {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    url: entry.url,
    origin: entry.origin,
    icon: entry.icon,
    category: entry.category,
    allowedRoles: entry.allowedRoles,
    embed: entry.embed,
    pinnedToRail: entry.pinnedToRail,
    status,
  };
}

export async function probeAppHealth(entry: AppConfigEntry, timeoutMs = 1500): Promise<AppStatus> {
  if (!entry.healthUrl) return "unknown";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(entry.healthUrl, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      cache: "no-store",
    });
    return res.status >= 200 && res.status < 400 ? "online" : "offline";
  } catch {
    return "offline";
  } finally {
    clearTimeout(timer);
  }
}
