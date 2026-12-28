import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const XAI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const STORED_EXPIRY_SKEW_MS = 60 * 60 * 1000;
// pi's proper-lockfile convention: `auth.json.lock` dir, stale after 10s untouched.
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 60_000;

let cached = null;
let refreshPromise = null;
let loggedSource = false;

function piAuthPath() {
  return process.env.PI_AUTH_PATH || path.join(os.homedir(), ".pi/agent/auth.json");
}

function grokCliAuthPath() {
  return process.env.GROK_CLI_AUTH_PATH || path.join(os.homedir(), ".grok/auth.json");
}

function grokBuildBaseUrl() {
  return process.env.GROK_BUILD_BASE_URL || "https://api.x.ai/v1";
}

export function resetGrokBuildAuthCache() {
  cached = null;
  refreshPromise = null;
  loggedSource = false;
}

export function isGrokBuildModel(model) {
  if (!model) return false;
  if (model.provider === "grok-build") return true;
  return /^(x-ai\/)?grok-/i.test(String(model.id || ""));
}

export function grokApiModelId(model) {
  if (model?.apiModelId) return model.apiModelId;
  const id = String(model?.id || "");
  return id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
}

function readJson(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function logSource(source) {
  if (loggedSource) return;
  loggedSource = true;
  console.log(`[grok-build] auth ${source}`);
}

function oauthFromPiAuth(auth, key) {
  const entry = auth?.[key];
  if (!entry || typeof entry !== "object") return null;
  if (entry.type === "api_key" && typeof entry.key === "string" && entry.key.trim()) {
    return { token: entry.key.trim(), expiresAt: null, refresh: null, persistKey: key };
  }
  if (typeof entry.access === "string" && entry.access) {
    return {
      token: entry.access,
      expiresAt: typeof entry.expires === "number" ? entry.expires : null,
      refresh: typeof entry.refresh === "string" ? entry.refresh : null,
      persistKey: key,
    };
  }
  return null;
}

function tokenStillGood(token, expiresAt) {
  if (!token) return false;
  if (typeof expiresAt === "number" && Date.now() >= expiresAt - REFRESH_SKEW_MS) return false;
  return true;
}

function readGrokCliToken() {
  const parsed = readJson(grokCliAuthPath());
  if (!parsed || typeof parsed !== "object") return null;
  const prefix = `https://auth.x.ai::${XAI_CLIENT_ID}`;
  for (const [key, value] of Object.entries(parsed)) {
    if (key === prefix || key.startsWith(`${prefix}`)) {
      const token = value?.key || value?.access_token || value?.access;
      if (typeof token === "string" && token) return token;
    }
  }
  return parsed.access_token || parsed.access || parsed.token || parsed.credentials?.access_token || null;
}

async function refreshAccessToken(refreshToken) {
  const response = await fetch(XAI_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: XAI_CLIENT_ID,
      refresh_token: refreshToken,
    }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`xAI token refresh failed (${response.status}): ${text.slice(0, 200)}`);
  }
  const data = await response.json();
  if (!data?.access_token) throw new Error("xAI token refresh missing access_token");
  return data;
}

function persistRefreshedToken(persistKey, data, previousRefresh) {
  const authPath = piAuthPath();
  const expires = Date.now() + (data.expires_in || 3600) * 1000 - STORED_EXPIRY_SKEW_MS;
  try {
    const auth = readJson(authPath) || {};
    auth[persistKey] = {
      ...(auth[persistKey] && typeof auth[persistKey] === "object" ? auth[persistKey] : {}),
      type: "oauth",
      access: data.access_token,
      refresh: data.refresh_token || previousRefresh,
      expires,
    };
    const tmp = `${authPath}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, authPath);
  } catch (error) {
    console.warn(`[grok-build] failed to persist refreshed token: ${error.message}`);
  }
  return expires;
}

// xAI rotates the refresh token on each use, so every process refreshing pi's auth.json
// (pi, grok-search, wide-search) must take pi's lock and re-read before refreshing.
async function withPiAuthLock(fn) {
  const lockPath = `${piAuthPath()}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lockPath);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          rmdirSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath}`);
      await new Promise((resolve) => setTimeout(resolve, 150 + Math.random() * 250));
    }
  }
  const touch = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(lockPath, now, now);
    } catch {}
  }, LOCK_STALE_MS / 2);
  try {
    return await fn();
  } finally {
    clearInterval(touch);
    try {
      rmdirSync(lockPath);
    } catch {}
  }
}

export async function resolveGrokBuildToken() {
  if (cached && tokenStillGood(cached.token, cached.expiresAt)) return cached.token;
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const auth = readJson(piAuthPath());
    const oauth = oauthFromPiAuth(auth, "grok-build") || oauthFromPiAuth(auth, "xai");
    if (oauth?.token) {
      if (tokenStillGood(oauth.token, oauth.expiresAt)) {
        cached = { token: oauth.token, expiresAt: oauth.expiresAt };
        logSource(`pi-auth:${oauth.persistKey}`);
        return oauth.token;
      }
      if (oauth.refresh) {
        return withPiAuthLock(async () => {
          const latest = oauthFromPiAuth(readJson(piAuthPath()), oauth.persistKey) || oauth;
          if (tokenStillGood(latest.token, latest.expiresAt)) {
            cached = { token: latest.token, expiresAt: latest.expiresAt };
            logSource(`pi-auth:${latest.persistKey}`);
            return latest.token;
          }
          const data = await refreshAccessToken(latest.refresh);
          const expiresAt = persistRefreshedToken(latest.persistKey, data, latest.refresh);
          cached = { token: data.access_token, expiresAt };
          logSource(`pi-auth:${latest.persistKey} (refreshed)`);
          return data.access_token;
        });
      }
    }

    const cliToken = readGrokCliToken();
    if (cliToken) {
      cached = { token: cliToken, expiresAt: null };
      logSource("grok-cli");
      return cliToken;
    }

    const envKey = process.env.XAI_API_KEY?.trim();
    if (envKey) {
      cached = { token: envKey, expiresAt: null };
      logSource("XAI_API_KEY");
      return envKey;
    }

    throw new Error(
      "Grok Build auth missing. Run pi `/login grok-build` or set XAI_API_KEY. Slack Grok does not go through OpenRouter.",
    );
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

async function grokBuildFetch(input, init) {
  const token = await resolveGrokBuildToken();
  const headers = new Headers(
    init?.headers
      || (input instanceof Request ? input.headers : undefined),
  );
  headers.set("Authorization", `Bearer ${token}`);

  if (typeof input === "string" || input instanceof URL) {
    return fetch(input, { ...init, headers });
  }
  return fetch(new Request(input, { ...init, headers }));
}

export function getGrokBuildLanguageModel(model) {
  return createOpenAICompatible({
    name: "grok-build",
    baseURL: grokBuildBaseUrl(),
    apiKey: "grok-build",
    fetch: grokBuildFetch,
  })(grokApiModelId(model));
}
