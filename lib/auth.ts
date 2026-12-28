/**
 * Auth helpers for Stranger Agents.
 *
 * Pluggable auth modes:
 *   - email-only: enter email → instant session (no verification)
 *   - magic-link: enter email → click link in inbox → session
 *   - google: Google OAuth → session
 *   - cloudflare-access: verified Cloudflare Access JWT → session
 *
 * JWT session cookies via jose. No passwords — invite-only, admin adds emails.
 */
import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { getDb } from "./db";
import { randomBytes } from "node:crypto";
import { appConfig } from "@/config/app";
import { sendEmail } from "./auth/send-email";
import { SESSION_COOKIE } from "@/lib/session-cookie";

const COOKIE_NAME = SESSION_COOKIE;
const JWT_SECRET = new TextEncoder().encode(appConfig.jwtSecret);
const SESSION_DURATION = 30 * 24 * 60 * 60; // 30 days in seconds

// ─── JWT ───

export type Session = {
  userId: number;
  email: string;
  name: string;
  role: string;
  toolProfile: string;
  capabilities: string[];
};

export async function createSessionToken(
  userId: number,
  email: string,
  role: string,
  toolProfile: string,
  capabilities: string[],
  name?: string,
): Promise<string> {
  return new SignJWT({
    userId,
    email,
    role,
    toolProfile,
    capabilities,
    name: name || email.split("@")[0],
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DURATION}s`)
    .sign(JWT_SECRET);
}

export async function verifySessionToken(token: string): Promise<Session | null> {
  try {
    const { payload } = await jwtVerify(token, JWT_SECRET);
    // A deleted (or id-reused) user's token stops working immediately.
    const row = getDb().prepare("SELECT email FROM users WHERE id = ?").get(payload.userId as number) as
      | { email: string }
      | undefined;
    if (!row || row.email.toLowerCase() !== String(payload.email).toLowerCase()) return null;
    const rawCaps = payload.capabilities;
    const capabilities = Array.isArray(rawCaps)
      ? rawCaps.filter((c): c is string => typeof c === "string")
      : [];
    return {
      userId: payload.userId as number,
      email: payload.email as string,
      name: (payload.name as string) || (payload.email as string).split("@")[0],
      role: payload.role as string,
      toolProfile: (payload.toolProfile as string) || "team",
      capabilities,
    };
  } catch {
    return null;
  }
}

// ─── Cookie helpers ───

export async function getSessionFromCookie(): Promise<Session | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(COOKIE_NAME)?.value;
  if (!token) return null;
  return verifySessionToken(token);
}

export function buildSessionCookie(token: string): string {
  const secure = appConfig.url.startsWith("https");
  const parts = [
    `${COOKIE_NAME}=${token}`,
    `Path=/`,
    `HttpOnly`,
    `SameSite=Lax`,
    `Max-Age=${SESSION_DURATION}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildLogoutCookie(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

// ─── Magic link tokens ───

export function createAuthToken(email: string): string {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 min
  getDb()
    .prepare("INSERT INTO auth_tokens (token, email, expires_at) VALUES (?, ?, ?)")
    .run(token, email, expiresAt);
  return token;
}

export function consumeAuthToken(token: string): string | null {
  const db = getDb();
  const row = db
    .prepare("SELECT email, expires_at, used FROM auth_tokens WHERE token = ?")
    .get(token) as { email: string; expires_at: string; used: number } | undefined;

  if (!row) return null;
  if (row.used) return null;
  if (new Date(row.expires_at) < new Date()) return null;

  db.prepare("UPDATE auth_tokens SET used = 1 WHERE token = ?").run(token);
  return row.email;
}

// ─── Magic link email ───

export async function sendMagicLinkEmail(email: string, token: string): Promise<boolean> {
  const link = `${appConfig.url}/api/auth/verify?token=${token}`;
  const appName = appConfig.name;

  return sendEmail({
    to: email,
    subject: `Sign in to ${appName}`,
    html: `
      <div style="font-family: -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 40px 20px;">
        <h2 style="margin-bottom: 8px;">${appName}</h2>
        <p style="line-height: 1.6;">Click the button below to sign in. This link expires in 10 minutes.</p>
        <a href="${link}" style="display: inline-block; background: #333; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: 500; margin: 20px 0;">Sign in to ${appName}</a>
        <p style="font-size: 13px; margin-top: 24px;">If you didn't request this, you can safely ignore this email.</p>
      </div>
    `,
  });
}

// ─── User lookup ───

export function getAppUrl(): string {
  return appConfig.url;
}

export function getUserByEmail(email: string) {
  return getDb()
    .prepare("SELECT * FROM users WHERE lower(email) = lower(?)")
    .get(email) as { id: number; email: string; name: string; role: string; tool_profile: string; invited?: number } | undefined;
}

/**
 * Get or create a user by email. Used by Google OAuth where we auto-provision
 * users if their domain is allowed.
 */
export function getOrCreateUser(email: string, name?: string) {
  const existing = getUserByEmail(email);
  if (existing) return existing;

  const db = getDb();
  const result = db
    .prepare("INSERT INTO users (email, name, role, tool_profile) VALUES (?, ?, 'member', 'team')")
    .run(email, name || email.split("@")[0]);

  return {
    id: result.lastInsertRowid as number,
    email,
    name: name || email.split("@")[0],
    role: "member",
    tool_profile: "team",
  };
}

export function updateLastLogin(userId: number) {
  getDb()
    .prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?")
    .run(userId);
}
