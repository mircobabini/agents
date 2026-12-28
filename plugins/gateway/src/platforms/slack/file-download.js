/**
 * Process Slack file attachments on incoming messages via the shared intake
 * in runtime/file-intake.js. Slack-specific parts: url_private auth and
 * files.info hydration for Slack Connect files.
 *
 * Save root: deployment.skills.slack_file_root or "data/slack-files" (relative
 * to the gateway working dir, gitignored). Per-thread subdirs keep the layout
 * predictable.
 */

import { downloadBuffer, processIncomingFiles } from "../../runtime/file-intake.js";

const SLACK_API_TIMEOUT_MS = 15000;

function isImageFile(file) {
  const mime = (file.mimetype || "").toLowerCase();
  return mime.startsWith("image/") && !mime.includes("svg");
}

// Slack Connect strips name/mimetype/url_private from the real-time event
// payload for files shared by external-team users; files.info returns them.
async function hydrateFile(file, botToken) {
  const res = await fetch(`https://slack.com/api/files.info?file=${encodeURIComponent(file.id)}`, {
    headers: { Authorization: `Bearer ${botToken}` },
    signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => null);
  if (!body) throw new Error(`unparseable response (HTTP ${res.status})`);
  if (!body.ok || !body.file) throw new Error(body.error || `HTTP ${res.status}`);
  return { ...file, ...body.file };
}

function fileUrl(file) {
  return file?.url_private_download || file?.url_private || file?.url;
}

async function describeSlackFile(rawFile, botToken) {
  let file = rawFile;
  if (!fileUrl(file) && file?.id && botToken) {
    try {
      file = await hydrateFile(file, botToken);
    } catch (err) {
      return { note: `[Attached file: ${file.id} — Slack sent no metadata and files.info failed: ${err.message}]` };
    }
  }

  const name = file.name || "unnamed";
  const mimetype = file.mimetype || "application/octet-stream";
  const url = fileUrl(file);
  if (!url) {
    const reason = file.file_access && file.file_access !== "visible"
      ? `file_access=${file.file_access}`
      : (file.mode ? `mode=${file.mode}` : "no download URL");
    return { note: `[Attached file: ${name}${file.id ? ` (${file.id})` : ""} — not retrievable: ${reason}. Say so; do not describe its contents. Ask the sender to re-share it.]` };
  }
  return { name, size: file.size || 0, url, mimetype, imageMime: isImageFile(file) ? mimetype.toLowerCase() : null };
}

/**
 * Download every file on a Slack message event.
 *
 * @param {object} args
 * @param {Array} args.files - event.files from Slack
 * @param {string} args.botToken - Slack bot token (for url_private auth)
 * @param {string} args.workspace - workspace name (subdir for saves)
 * @param {string} args.threadTs - thread timestamp (subdir for saves)
 * @param {boolean} args.saveAllowed - whether to write binaries to disk
 * @param {string} [args.saveRoot] - override for save root
 * @returns {Promise<{ inlineText, savedFiles, images, notes }>}
 */
export async function processSlackFiles({
  files,
  botToken,
  workspace = "default",
  threadTs = "no-thread",
  saveAllowed = false,
  saveRoot = "data/slack-files",
  downscaleFactor = null,
}) {
  const headers = botToken ? { Authorization: `Bearer ${botToken}` } : undefined;
  return processIncomingFiles({
    files,
    describe: (file) => describeSlackFile(file, botToken),
    download: (url) => downloadBuffer(url, { headers }),
    workspace,
    threadId: threadTs,
    saveAllowed,
    saveRoot,
    downscaleFactor,
  });
}
