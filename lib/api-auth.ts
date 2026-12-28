/**
 * Unified auth for API routes.
 *
 * Supports two auth methods:
 * 1. Cookie session (fg-session JWT) — used by the web UI (legacy prefix retained for compat)
 * 2. Bearer token (API key) — used by the CLI and external tools
 *
 * API keys are SHA-256 hashed and stored in the api_keys table.
 */

import { createHash, randomBytes } from "node:crypto";
import { getSessionFromCookie, verifySessionToken } from "./auth";
import { getApiKeyByHash, touchApiKeyUsage, insertApiKey, createId, getDb } from "./db";
import { parseCapabilities } from "./admin";
import { apiKeyScopeAllows, parseScopes, type ScopeRequirement } from "./api-scopes";

export type ApiSession = {
  userId: number;
  email: string;
  name: string;
  role: string;
  toolProfile: string;
  capabilities: string[];
  authMethod: "cookie" | "api-key";
  /** Scopes of the API key used (empty = unscoped, or a cookie session). */
  scopes?: string[];
  /** Id of the API key used, so long-lived responses can notice it was revoked. */
  apiKeyId?: string;
};

/** False once the key has been deleted (revoked). */
export function apiKeyExists(id: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM api_keys WHERE id = ?").get(id);
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function generateApiKey(userId: number, name: string, scopes?: string[]) {
  const rawKey = `fg_${randomBytes(32).toString("hex")}`;
  const keyHash = hashApiKey(rawKey);
  const keyPrefix = rawKey.slice(0, 10);
  const id = createId();
  const record = insertApiKey({ id, userId, name, keyHash, keyPrefix, scopes });
  return { rawKey, record };
}

/**
 * Authenticate a request using either cookie or API key.
 * Checks Authorization: Bearer header first, then cookie.
 *
 * Scoped API keys only authenticate on routes that pass a matching
 * `scope`; `requireScope` additionally rejects unscoped keys and sessions
 * (see lib/api-scopes.ts).
 */
export async function getApiSession(request?: Request, scopeReq: ScopeRequirement = {}): Promise<ApiSession | null> {
  if (request) {
    const authHeader = request.headers.get("Authorization");
    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.slice(7).trim();

      // JWT token used as bearer
      if (token.includes(".")) {
        const session = await verifySessionToken(token);
        // Scopes limit API keys only; a session JWT passes `scope` routes unless they set requireScope.
        if (session) return scopeReq.requireScope ? null : { ...session, authMethod: "cookie" };
      }

      // API key (fg_ prefix)
      if (token.startsWith("fg_")) {
        const hash = hashApiKey(token);
        const keyRecord = getApiKeyByHash(hash);
        if (keyRecord) {
          const scopes = parseScopes(keyRecord.scopes);
          if (!apiKeyScopeAllows(scopes, scopeReq)) return null;
          touchApiKeyUsage(keyRecord.id);
          return {
            userId: keyRecord.user_id,
            email: keyRecord.email,
            name: keyRecord.name,
            role: keyRecord.role,
            toolProfile: keyRecord.tool_profile,
            capabilities: parseCapabilities(keyRecord.capabilities),
            authMethod: "api-key",
            scopes,
            apiKeyId: keyRecord.id,
          };
        }
      }

      return null;
    }
  }

  if (scopeReq.requireScope) return null;
  const session = await getSessionFromCookie();
  if (session) return { ...session, authMethod: "cookie" };
  return null;
}
