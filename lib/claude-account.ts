import { deleteUserPluginSecret, getUserPluginSecret, getUserPluginSecretMeta, setUserPluginSecret } from "@/lib/secrets";

// A member's own Claude subscription login: the long-lived OAuth token `claude setup-token` prints,
// stored encrypted per user and handed to their Claude Code sessions as CLAUDE_CODE_OAUTH_TOKEN.
const PLUGIN = "claude-account";
const NAME = "oauth-token";

const TOKEN = /^sk-ant-oat01-[A-Za-z0-9_-]{20,400}$/;

export type ClaudeAccountStatus = { connected: boolean; updatedAt: string | null };

/** Whether a string looks like a `claude setup-token` token. */
export function isClaudeOAuthToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN.test(value);
}

/** Connected only when the saved token still decrypts (a rotated key or bad row means reconnect). */
export function claudeAccountStatus(userId: number): ClaudeAccountStatus {
  const meta = getUserPluginSecretMeta(userId, PLUGIN, NAME);
  if (!meta.configured || claudeAccountToken(userId) === null) return { connected: false, updatedAt: null };
  return { connected: true, updatedAt: meta.updatedAt };
}

/** The user's saved token, or null when none is saved or it can't be decrypted. */
export function claudeAccountToken(userId: number): string | null {
  try {
    const secret = getUserPluginSecret<{ token?: unknown }>(userId, PLUGIN, NAME);
    const token = secret?.value?.token;
    return isClaudeOAuthToken(token) ? token : null;
  } catch {
    return null;
  }
}

export function saveClaudeAccountToken(userId: number, token: string): ClaudeAccountStatus {
  const clean = token.trim();
  if (!isClaudeOAuthToken(clean)) throw new Error("That doesn't look like a Claude token (it starts with sk-ant-oat01-)");
  setUserPluginSecret(userId, PLUGIN, NAME, { token: clean });
  return claudeAccountStatus(userId);
}

export function disconnectClaudeAccount(userId: number): ClaudeAccountStatus {
  deleteUserPluginSecret(userId, PLUGIN, NAME);
  return { connected: false, updatedAt: null };
}

// ── `claude setup-token` screen parsing (pure, for tests) ──

const OSC_LINK = /\x1b\]8;[^;\x07\x1b]*;(https:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/g;
const PLAIN_URL = /https:\/\/[^\s\x07\x1b"'<>]+/g;

function isAuthorizeUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && /(^|\.)claude\.(com|ai)$/.test(u.hostname) && /\/oauth\/authorize$/.test(u.pathname);
  } catch {
    return false;
  }
}

/** Strip escape sequences (and OSC 8 link wrappers) to the visible text. */
export function visibleText(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

/** The sign-in URL `claude setup-token` shows, from its terminal output. */
export function setupTokenUrl(raw: string): string | null {
  for (const m of raw.matchAll(OSC_LINK)) if (isAuthorizeUrl(m[1])) return m[1];
  for (const m of visibleText(raw).matchAll(PLAIN_URL)) if (isAuthorizeUrl(m[0])) return m[0];
  return null;
}

/** The token `claude setup-token` prints once the code is accepted. */
export function setupTokenResult(raw: string): string | null {
  const text = visibleText(raw).replace(/\s+/g, " ");
  const m = text.match(/sk-ant-oat01-[A-Za-z0-9_-]{20,400}/);
  return m ? m[0] : null;
}

/** A failure line after the code was pasted, if any. */
export function setupTokenError(raw: string): string | null {
  const text = visibleText(raw);
  const m = text.match(/(?:OAuth error|Login failed|Invalid code|\berror:)[^\n]{0,160}/i);
  return m ? m[0].trim() : null;
}
