/**
 * Admin role + capability helpers for Stranger Agents.
 *
 * - ensureAdminRole(email) — promotes user to admin if in STRANGER_AGENTS_ADMIN_EMAILS
 * - requireAdminResponse(session) — guard returning 403 if not admin
 * - ensureCapabilities(email) — merges env-granted caps into the DB row
 * - requireCapability(session, cap) — guard returning 403 unless admin or has cap
 *
 * Capabilities are granular grants for cases where full admin is too much.
 * Admin always passes every capability check — never check both.
 */
import { getDb } from "./db";
import { appConfig } from "@/config/app";

function parseEmailList(raw: string): string[] {
  return raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Parsed list of emails that should always have admin role.
 * Loaded once from STRANGER_AGENTS_ADMIN_EMAILS.
 */
const ADMIN_EMAILS: string[] = parseEmailList(appConfig.adminEmails);

/**
 * Per-capability email allowlists loaded from env. Keys are the capability
 * names callers pass to `requireCapability`. Values are the email lists from
 * the matching env var. Add new capabilities here as they get defined.
 */
const CAPABILITY_EMAILS: Record<string, string[]> = {
  manage_feeds: parseEmailList(appConfig.capabilities.manageFeeds),
};

/**
 * If the email is in STRANGER_AGENTS_ADMIN_EMAILS, ensure the user's DB role is 'admin'.
 * Called on every login to keep the admin list in sync with the env var.
 * Returns the (possibly updated) role.
 */
export function ensureAdminRole(email: string): string {
  if (ADMIN_EMAILS.includes(email.toLowerCase())) {
    getDb()
      .prepare("UPDATE users SET role = 'admin' WHERE email = ? AND role != 'admin'")
      .run(email);
    return "admin";
  }
  // Return current role from DB
  const row = getDb()
    .prepare("SELECT role FROM users WHERE email = ?")
    .get(email) as { role: string } | undefined;
  return row?.role || "member";
}

/**
 * Guard for API routes that require admin role.
 * Returns null if authorized, or a 403 Response to return immediately.
 */
export function requireAdminResponse(session: { role: string } | null): Response | null {
  if (!session) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }
  if (session.role !== "admin") {
    return Response.json({ error: "Admin access required" }, { status: 403 });
  }
  return null;
}

/**
 * Check if a tool profile requires admin role.
 * Only 'admin' and 'owner' profiles include sensitive tool groups (files, shell).
 */
export function profileRequiresAdmin(profile: string): boolean {
  return profile === "admin";
}

// ─── Capabilities ───

/**
 * Read the user's capabilities array from the DB row (parses the JSON column).
 * Returns an empty array if the user is missing or the column is empty/invalid.
 */
export function getUserCapabilities(email: string): string[] {
  const row = getDb()
    .prepare("SELECT capabilities FROM users WHERE email = ?")
    .get(email) as { capabilities: string } | undefined;
  return parseCapabilities(row?.capabilities);
}

/**
 * Parse a JSON-encoded capabilities column into a string array. Tolerates
 * NULL, undefined, and malformed JSON by returning an empty array, since
 * older rows predate the column default.
 */
export function parseCapabilities(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Sync env-granted capabilities into the user's row. Env grants ADD caps;
 * they never remove caps already on the row, so a future admin UI can grant
 * caps directly in the DB without env sync overwriting them on next login.
 * Returns the merged capability list.
 */
export function ensureCapabilities(email: string): string[] {
  const normalized = email.toLowerCase();
  const envCaps: string[] = [];
  for (const [cap, emails] of Object.entries(CAPABILITY_EMAILS)) {
    if (emails.includes(normalized)) envCaps.push(cap);
  }

  const existing = getUserCapabilities(email);
  const merged = Array.from(new Set([...existing, ...envCaps]));

  if (merged.length !== existing.length) {
    getDb()
      .prepare("UPDATE users SET capabilities = ? WHERE email = ?")
      .run(JSON.stringify(merged), email);
  }
  return merged;
}

/**
 * Guard for API routes that require a specific capability. Admin always
 * passes. Returns null if authorized, or a Response to return immediately.
 */
export function requireCapability(
  session: { role: string; capabilities?: string[] } | null,
  capability: string,
): Response | null {
  if (!session) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }
  if (session.role === "admin") return null;
  if (session.capabilities?.includes(capability)) return null;
  return Response.json({ error: "Forbidden" }, { status: 403 });
}
