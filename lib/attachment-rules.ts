/**
 * Upload rules shared by the server and the browser. No imports.
 */

export const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB
/** Videos, when screen recording (`chat.screen_record`) is on. */
export const MAX_VIDEO_FILE_SIZE = 100 * 1024 * 1024; // 100 MB

/** Quick recordings are shrunk on the server and removed after a while; HQ ones are kept as recorded. */
export type RecordingQuality = "quick" | "hq";
/** HQ recordings upload in chunks, so they can pass proxy and CDN body limits. */
export const MAX_HQ_RECORDING_SIZE = 1024 * 1024 * 1024; // 1 GB
/** Recordings upload in pieces this size. */
export const RECORDING_CHUNK_BYTES = 16 * 1024 * 1024;

export function maxRecordingBytes(quality: RecordingQuality): number {
  return quality === "hq" ? MAX_HQ_RECORDING_SIZE : MAX_VIDEO_FILE_SIZE;
}

/** The upload limit for a file of this MIME type. */
export function maxUploadBytes(mimeType: string, videosAllowed: boolean): number {
  return videosAllowed && mimeType.toLowerCase().startsWith("video/") ? MAX_VIDEO_FILE_SIZE : MAX_FILE_SIZE;
}

// Blocked extensions — executable, archive, and script types
export const BLOCKED_EXTENSIONS = new Set([
  "exe", "msi", "bat", "cmd", "com", "scr", "pif",
  "js", "jsx", "ts", "mjs", "cjs", "vbs", "vbe", "wsf", "wsh",
  "ps1", "psm1", "psd1",
  "sh", "bash", "zsh", "csh",
  "zip", "rar", "7z", "tar", "gz", "bz2", "xz",
  "dll", "sys", "drv",
  "iso", "img", "dmg",
  "jar", "war", "ear",
  "app", "deb", "rpm",
  "py", "pyc", "pyw", "rb", "pl",
]);

export function getExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot < 0) return "";
  return filename.slice(dot + 1).toLowerCase();
}

export function isBlocked(filename: string): boolean {
  return BLOCKED_EXTENSIONS.has(getExtension(filename));
}
