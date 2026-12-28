import { DOWNLOAD_TIMEOUT_MS, downloadBuffer, fileExtension, processIncomingFiles } from "../../runtime/file-intake.js";

const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "gif", "webp"];

/**
 * An Ember attachment ({ filename, content_type, byte_size, path | url }) as
 * the gateway keeps it, with an absolute URL on `origin`. Anything pointing
 * off the Ember origin is dropped: only Ember's own signed file addresses are fetched.
 */
export function normalizeAttachment(raw, origin) {
  if (!raw || typeof raw !== "object") return null;
  const address = String(raw.url || raw.path || "");
  let url;
  try {
    url = new URL(address, origin);
  } catch {
    return null;
  }
  const filePath = url.pathname.startsWith("/files/") || /^\/rooms\/[^/]+\/[^/]+\/files\/[^/]+\/[^/]+\/[^/]+$/.test(url.pathname);
  // new URL() already decodes %2e dot segments and turns a backslash into "/", so traversal has to be
  // refused on the address as given. Signed Ember paths carry none of these; query and fragment are not checked.
  const rawPath = address.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/)[0];
  if (/%(?:2e|2f|5c)|\\|(?:^|\/)\.\.?(?:\/|$)/i.test(rawPath)) return null;
  if (url.origin !== origin || !filePath) return null;
  url.hash = "";
  return {
    name: String(raw.filename || "file"),
    size: Number(raw.byte_size) || 0,
    mimetype: String(raw.content_type || "application/octet-stream"),
    url: url.href,
  };
}

function imageMime(file) {
  const mime = file.mimetype.toLowerCase();
  if (mime.startsWith("image/") && !mime.includes("svg")) return mime;
  const ext = fileExtension(file.name);
  if (!IMAGE_EXTENSIONS.includes(ext)) return null;
  return ext === "jpg" ? "image/jpeg" : `image/${ext}`;
}

/** Download Ember attachments through the shared intake: vision images, inline text, saved files. */
export function processEmberFiles({ files, workspace, threadId, saveAllowed = false, saveRoot = "data/ember-files", downscaleFactor = null }) {
  return processIncomingFiles({
    files,
    describe: (file) => ({ ...file, imageMime: imageMime(file) }),
    download: (url) => downloadBuffer(url, { timeoutMs: DOWNLOAD_TIMEOUT_MS }),
    workspace,
    threadId,
    saveAllowed,
    saveRoot,
    downscaleFactor,
  });
}
