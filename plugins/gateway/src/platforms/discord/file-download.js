/**
 * Process Discord message attachments via the shared intake in
 * runtime/file-intake.js. Discord CDN URLs are public (no auth header) but
 * expire, so everything is downloaded immediately.
 */

import { DOWNLOAD_TIMEOUT_MS, downloadBuffer, fileExtension, processIncomingFiles } from "../../runtime/file-intake.js";

function isImageFile(att) {
  const mime = (att.contentType || "").toLowerCase();
  if (mime.startsWith("image/") && !mime.includes("svg")) return true;
  // Discord sometimes omits contentType; fall back to extension.
  return ["jpg", "jpeg", "png", "gif", "webp"].includes(fileExtension(att.name));
}

function guessImageMime(att) {
  const mime = (att.contentType || "").toLowerCase();
  if (mime.startsWith("image/")) return mime;
  const ext = fileExtension(att.name);
  return ext === "jpg" ? "image/jpeg" : `image/${ext}`;
}

function describeDiscordAttachment(att) {
  const name = att.name || "unnamed";
  const url = att.url || att.proxyURL;
  if (!url) return { note: `[Attached file: ${name} — no download URL]` };
  return {
    name,
    size: att.size || 0,
    url,
    mimetype: att.contentType || "application/octet-stream",
    imageMime: isImageFile(att) ? guessImageMime(att) : null,
  };
}

/**
 * @param {object} args
 * @param {Array} args.attachments - discord.js Attachment objects
 * @param {string} args.workspace - guild id or "dm" (save subdir)
 * @param {string} args.threadId - thread id (save subdir)
 * @param {boolean} args.saveAllowed - write binaries to disk?
 * @returns {Promise<{ inlineText, savedFiles, images, notes }>}
 */
export async function processDiscordFiles({
  attachments,
  workspace = "default",
  threadId = "no-thread",
  saveAllowed = false,
  saveRoot = "data/discord-files",
  downscaleFactor = null,
  downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
}) {
  return processIncomingFiles({
    files: Array.isArray(attachments) ? attachments : [...(attachments?.values?.() || [])],
    describe: describeDiscordAttachment,
    download: (url) => downloadBuffer(url, { timeoutMs: downloadTimeoutMs }),
    workspace,
    threadId,
    saveAllowed,
    saveRoot,
    downscaleFactor,
  });
}
