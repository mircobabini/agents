import { readFile, stat } from "node:fs/promises";
import { originalMetadata } from "../slack/session-attachments.js";
import { ANDROID_CHANNEL_ID, ANDROID_THREAD_ID, ANDROID_WORKSPACE_ID } from "../../session-bridge/android-thread.mjs";

const VISION_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const ATTACHMENT_ID = /^a_[A-Za-z0-9_-]{6,64}$/;

// Bridge messages are Slack-shaped; the app wants plain text.
function unescapeSlack(text) {
  return String(text ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function footerOf(blocks) {
  return (Array.isArray(blocks) ? blocks : [])
    .filter((block) => block?.type === "context")
    .flatMap((block) => block.elements || [])
    .map((element) => element?.text)
    .filter((text) => typeof text === "string" && text.trim())
    .join(" · ");
}

function sectionText(blocks) {
  const first = Array.isArray(blocks) ? blocks[0] : null;
  return first?.type === "section" && typeof first.text?.text === "string" ? first.text.text : null;
}

// Status cards and lifecycle notices are section blocks; service notices carry
// bridgeTone; everything else is native session output.
export function classifyBridgeMessage(message) {
  if (message?.bridgeTone === "error") return "error";
  if (message?.bridgeTone) return "notice";
  if (sectionText(message?.blocks) !== null) return "status";
  return "reply";
}

export function bridgeMessageText(message) {
  const kind = classifyBridgeMessage(message);
  const footer = footerOf(message?.blocks);
  if (kind === "reply") return { text: unescapeSlack(message?.text), footer };
  const body = kind === "status" ? sectionText(message.blocks) : unescapeSlack(message?.text);
  return { text: footer ? `${body}\n${footer}` : body, footer };
}

/**
 * Session bridge IO for one android thread, matching createSlackBridgeIo:
 * postMessage returns { ts } (the app message id), and only status rows posted
 * or adopted through this IO can be updated in place.
 */
export function createAndroidBridgeIo(androidClient, { threadId, bindingMeta = () => null } = {}) {
  if (!androidClient?.postMessage || !androidClient?.updateMessage || !androidClient?.store) throw new TypeError("an android client is required");
  if (!ANDROID_THREAD_ID.test(String(threadId ?? ""))) throw new TypeError("an android thread id is required");
  const owned = new Set();
  const meta = () => ({ terminal: true, binding: bindingMeta() ?? null });
  return {
    async postMessage(message = {}) {
      const kind = classifyBridgeMessage(message);
      const { text, footer } = bridgeMessageText(message);
      const posted = kind === "reply"
        ? androidClient.postMessage({ threadId, role: "assistant", kind: "reply", text, meta: { ...meta(), ...(footer ? { footer } : {}) } })
        : androidClient.postMessage({ threadId, role: "status", kind: kind === "error" ? "error" : "progress", text, meta: meta() });
      if (!posted?.id) throw new Error("Android thread is unavailable");
      if (kind !== "reply") owned.add(posted.id);
      return { ts: posted.id };
    },
    async adoptMessage({ ts } = {}) {
      const row = typeof ts === "string" ? androidClient.store.getMessage(ts) : null;
      if (!row || row.thread_id !== threadId || row.role !== "status") {
        throw new Error("session bridge update target is not an owned status message in this thread");
      }
      owned.add(ts);
      return { ts };
    },
    async updateMessage({ ts, ...message } = {}) {
      if (!owned.has(ts)) throw new Error("session bridge may update only messages posted through this ingress IO");
      const updated = androidClient.updateMessage(ts, { text: bridgeMessageText(message).text });
      if (!updated) throw new Error("Android status message is unavailable");
      return { ts };
    },
  };
}

/** Native file intake for android uploads: copies app attachment bytes into
 * the session file store under the same limits as the Slack intake.
 */
export function createAndroidAttachmentIntake({ androidClient, store, maxFileBytes = 25 * 1024 * 1024, maxBatchBytes = 50 * 1024 * 1024 }) {
  if (!androidClient?.store || !store?.saveBatch) throw new Error("Android attachment intake requires the app store and a native file store");
  return async ({ native, workspaceId, files }) => {
    if (workspaceId !== ANDROID_WORKSPACE_ID) throw new Error("Attachment workspace mismatch");
    if (!Array.isArray(files) || files.length > 20) throw new Error("Invalid native attachment batch");
    const seen = new Set();
    const attachments = [];
    let total = 0;
    for (const descriptor of files) {
      const id = descriptor?.providerFileId;
      if (!ATTACHMENT_ID.test(id ?? "") || seen.has(id)) throw new Error("Invalid android file identity");
      seen.add(id);
      const row = androidClient.store.getFile(id);
      if (!row || row.thread_id !== descriptor.threadId) throw new Error("Android attachment is unavailable");
      // Same filename/MIME rules as Slack originals; size checked before reading.
      const metadata = originalMetadata({ name: row.name, mimetype: row.mime });
      const { size } = await stat(row.path);
      if (size > maxFileBytes || total + size > maxBatchBytes) throw new Error("Native attachment size limit exceeded");
      const buffer = await readFile(row.path);
      if (buffer.length !== size) throw new Error("Android attachment changed while reading");
      total += buffer.length;
      attachments.push({ providerFileId: row.id, ...metadata, buffer });
    }
    const result = await store.saveBatch({ session: native, workspaceId, attachments });
    if (!result.ok) throw new Error("Native attachment batch could not be stored");
    const output = [];
    for (const file of result.files) {
      const resolved = await store.resolveInput({ session: native, handle: file.handle });
      output.push({ type: VISION_MIMES.has(resolved.mime) ? "image" : "file", path: resolved.path, mime: resolved.mime, name: resolved.filename, handle: resolved.handle });
    }
    return output;
  };
}

/** files.uploadV2 stand-in for the artifact publisher: stores each file in the
 * android store and posts one assistant message carrying them.
 */
export function createAndroidUploadClient(androidClient, { bindingMeta = () => null } = {}) {
  return {
    files: {
      async uploadV2({ channel_id: channelId, thread_ts: threadId, file_uploads: uploads } = {}) {
        if (channelId !== ANDROID_CHANNEL_ID || !ANDROID_THREAD_ID.test(String(threadId ?? "")) || !Array.isArray(uploads) || !uploads.length) {
          throw new Error("Android upload destination is invalid");
        }
        const stored = [];
        for (const upload of uploads) stored.push(await androidClient.storeFile(threadId, { name: upload.filename, source: upload.file }));
        const posted = androidClient.postMessage({ threadId, role: "assistant", kind: "reply", text: "", files: stored,
          meta: { terminal: true, attachment: true, binding: bindingMeta(threadId) ?? null } });
        if (!posted?.id) throw new Error("Android thread is unavailable");
        return { ok: true, files: stored.map((file) => ({ id: file.id })) };
      },
    },
  };
}
