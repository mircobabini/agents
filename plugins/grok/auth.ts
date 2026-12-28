/**
 * xAI auth for the Grok plugin.
 *
 * Order: XAI_API_KEY → Grok Build OAuth in GROK_AUTH_FILE (default
 * ~/.pi/agent/auth.json, `grok-build` or `xai` entry). OAuth tokens within an
 * hour of expiry are refreshed and written back atomically.
 */

import { readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const OAUTH_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const OAUTH_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const REFRESH_SKEW_MS = 60 * 60 * 1000;
const PROVIDER_KEYS = ["grok-build", "xai"] as const;

export class GrokAuthError extends Error {}

type OAuthEntry = { type?: string; access?: string; refresh?: string; expires?: number; [k: string]: unknown };

export function authFilePath(): string {
  return process.env.GROK_AUTH_FILE?.trim() || join(homedir(), ".pi", "agent", "auth.json");
}

function jwtExpiryMs(token: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf-8")) as { exp?: number };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function persist(path: string, auth: Record<string, unknown>): void {
  const tmp = join(dirname(path), `.auth.${process.pid}.${Date.now()}.json`);
  writeFileSync(tmp, JSON.stringify(auth, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

async function refresh(entry: OAuthEntry): Promise<OAuthEntry> {
  if (!entry.refresh) throw new GrokAuthError("Grok Build token expired and has no refresh token. Re-login: pi /login grok-build");
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: OAUTH_CLIENT_ID, refresh_token: entry.refresh }),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!res.ok || !data.access_token) {
    throw new GrokAuthError(`Grok Build token refresh failed (${res.status}). Re-login: pi /login grok-build`);
  }
  return {
    ...entry,
    type: "oauth",
    access: data.access_token,
    refresh: data.refresh_token || entry.refresh,
    expires: Date.now() + (data.expires_in || 3600) * 1000 - REFRESH_SKEW_MS,
  };
}

export async function resolveXaiToken(): Promise<{ token: string; source: string }> {
  const apiKey = process.env.XAI_API_KEY?.trim();
  if (apiKey) return { token: apiKey, source: "XAI_API_KEY" };

  const path = authFilePath();
  let auth: Record<string, unknown>;
  try {
    auth = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    throw new GrokAuthError(`No xAI auth: set XAI_API_KEY or log in to Grok Build so ${path} has a token.`);
  }
  const key = PROVIDER_KEYS.find((k) => (auth[k] as OAuthEntry | undefined)?.access);
  if (!key) throw new GrokAuthError(`No grok-build token in ${path}. Re-login: pi /login grok-build`);

  let entry = auth[key] as OAuthEntry;
  const expiresAt = Math.min(entry.expires ?? Infinity, jwtExpiryMs(entry.access!) ?? Infinity);
  if (expiresAt <= Date.now() + REFRESH_SKEW_MS) {
    entry = await refresh(entry);
    try {
      const latest = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
      persist(path, { ...latest, [key]: entry });
    } catch {
      persist(path, { ...auth, [key]: entry });
    }
  }
  return { token: entry.access!, source: `${path}#${key}` };
}
