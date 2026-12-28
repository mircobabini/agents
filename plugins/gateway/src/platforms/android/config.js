import path from "node:path";

const DEFAULT_PORT = 8791;
const DEFAULT_WAIT_MS = 90_000;
const MAX_WAIT_MS = 15 * 60_000;

export function validTimeZone(value) {
  if (!value || typeof value !== "string") return null;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format();
    return value;
  } catch {
    return null;
  }
}

/**
 * Normalize platforms.android into runnable settings. Returns null when the
 * platform is disabled or has no usable secret, so a half-configured overlay is
 * a logged no-op rather than an unauthenticated listener.
 */
export function normalizeAndroidConfig(androidConfig, { historyDbPath = null, logger = console } = {}) {
  if (!androidConfig || androidConfig.enabled !== true) return null;
  const secret = String(androidConfig.secret || (androidConfig.secret_env ? process.env[androidConfig.secret_env] : "") || "").trim();
  if (secret.length < 16) {
    logger.warn?.("[agents-gateway][android] platform enabled but no secret (>=16 chars) configured — skipping");
    return null;
  }
  const port = Number(androidConfig.port);
  const dataDir = androidConfig.data_dir
    || (historyDbPath ? path.join(path.dirname(historyDbPath), "android") : path.join("data", "android"));
  const waitMs = Number(androidConfig.default_wait_ms);
  return {
    host: androidConfig.host || "127.0.0.1",
    port: Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT,
    secret,
    workspaceId: androidConfig.workspace_id || "android",
    channelId: androidConfig.channel_id || "android",
    personId: androidConfig.person || null,
    // Owner's IANA zone when the app does not send one (Slack gets it from the profile).
    timeZone: validTimeZone(androidConfig.time_zone),
    dataDir,
    dbPath: androidConfig.db_path || path.join(dataDir, "android.db"),
    // Absolute: attachment paths are handed to the model and to skill workers with another cwd.
    filesDir: path.resolve(androidConfig.files_dir || path.join(dataDir, "files")),
    defaultWaitMs: Number.isFinite(waitMs) && waitMs > 0 ? Math.min(waitMs, MAX_WAIT_MS) : DEFAULT_WAIT_MS,
    maxWaitMs: MAX_WAIT_MS,
    maxBodyBytes: Number(androidConfig.max_body_bytes) > 0 ? Number(androidConfig.max_body_bytes) : 30 * 1024 * 1024,
    maxAttachmentBytes: Number(androidConfig.max_attachment_bytes) > 0 ? Number(androidConfig.max_attachment_bytes) : 25 * 1024 * 1024,
    historyLimit: Number(androidConfig.history_limit) > 0 ? Number(androidConfig.history_limit) : 40,
  };
}
