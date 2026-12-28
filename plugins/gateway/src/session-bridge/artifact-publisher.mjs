import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { canonicalSessionThread } from "./session-thread.mjs";

const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const NATIVE_FIELDS = ["serverId", "terminalId", "nativeSessionId"];

export class SessionArtifactPublisherError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "SessionArtifactPublisherError";
    this.code = code;
  }
}

/**
 * Explicit single-file publication from a private, per-native export folder.
 * This module never watches the folder and never retries an upload.
 */
export function createSessionArtifactPublisher({
  stateRoot,
  fileStore,
  client,
  maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
} = {}) {
  if (typeof stateRoot !== "string" || !path.isAbsolute(stateRoot)) {
    throw new SessionArtifactPublisherError("INVALID_ROOT", "stateRoot must be absolute");
  }
  if (!fileStore?.publishArtifact || !fileStore?.resolvePublishedArtifact) {
    throw new SessionArtifactPublisherError("INVALID_FILE_STORE", "SessionFileStore publication APIs are required");
  }
  if (!client?.files?.uploadV2) {
    throw new SessionArtifactPublisherError("INVALID_SLACK_CLIENT", "Slack files.uploadV2 is required");
  }
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes < 1) {
    throw new SessionArtifactPublisherError("INVALID_LIMIT", "maxUploadBytes must be positive");
  }
  const configuredRoot = path.resolve(stateRoot);

  async function describe({ native } = {}) {
    const identity = validateNative(native);
    const root = await requirePrivateRoot(configuredRoot);
    const exportsRoot = path.join(root, "exports");
    await ensurePrivateDirectory(exportsRoot);
    const directory = path.join(exportsRoot, nativeKey(identity));
    await ensurePrivateDirectory(directory);
    return { directory, native: identity };
  }

  async function publish({ native, filename, workspaceId, channelId, threadTs } = {}) {
    const identity = validateNative(native);
    const safeFilename = validateFilename(filename);
    const destination = canonicalSessionThread({ workspaceId, channelId, threadTs },
      SessionArtifactPublisherError, "INVALID_DESTINATION", "a canonical Slack DM thread is required");
    const { directory } = await describe({ native: identity });
    const requestedPath = path.join(directory, safeFilename);
    await inspectRequestedFile(requestedPath, maxUploadBytes);

    const registered = await fileStore.publishArtifact({
      session: identity,
      allowedRoot: directory,
      filePath: requestedPath,
    });
    const resolved = await fileStore.resolvePublishedArtifact({
      session: identity,
      handle: registered.handle,
      allowedRoot: directory,
    });
    if (resolved.path !== requestedPath) {
      throw new SessionArtifactPublisherError("CONTENT_CHANGED", "artifact path changed during registration");
    }
    const bytes = await readOriginalBytes(requestedPath, resolved.size, maxUploadBytes);

    let response;
    try {
      response = await client.files.uploadV2({
        channel_id: destination.channelId,
        thread_ts: destination.threadTs,
        file_uploads: [{ filename: safeFilename, file: bytes }],
      });
    } catch {
      return { status: "uncertain", reason: "upload_outcome_unknown", handle: registered.handle,
        filename: safeFilename, size: bytes.length };
    }
    if (response?.ok !== true) {
      return { status: "uncertain", reason: "upload_outcome_unknown", handle: registered.handle,
        filename: safeFilename, size: bytes.length };
    }
    const fileIds = extractFileIds(response);
    return { status: "published", handle: registered.handle, filename: safeFilename,
      size: bytes.length, upload: { ok: true, fileIds } };
  }

  return { describe, publish };
}

function validateNative(native) {
  if (!native || typeof native !== "object") throw new SessionArtifactPublisherError("INVALID_NATIVE", "native identity is required");
  return Object.fromEntries(NATIVE_FIELDS.map((field) => [field, requiredSafeString(native[field], `native.${field}`, 1024)]));
}

function validateFilename(value) {
  const filename = requiredSafeString(value, "filename", 255);
  if (filename === "." || filename === ".." || filename.includes("/") || filename.includes("\\")
    || path.isAbsolute(filename) || path.basename(filename) !== filename) {
    throw new SessionArtifactPublisherError("INVALID_FILENAME", "filename must be one relative file name");
  }
  if (Buffer.byteLength(filename) > 255) {
    throw new SessionArtifactPublisherError("INVALID_FILENAME", "filename exceeds 255 UTF-8 bytes");
  }
  return filename;
}

async function requirePrivateRoot(root) {
  let info;
  try { info = await lstat(root); } catch (cause) {
    throw new SessionArtifactPublisherError("INVALID_ROOT", "stateRoot must already exist", { cause });
  }
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || await realpath(root) !== root) {
    throw new SessionArtifactPublisherError("UNSAFE_ROOT", "stateRoot must be canonical, private, and non-symlinked");
  }
  return root;
}

async function ensurePrivateDirectory(directory) {
  try { await mkdir(directory, { mode: 0o700 }); }
  catch (error) { if (error?.code !== "EEXIST") throw error; }
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new SessionArtifactPublisherError("UNSAFE_PATH", "export directory must be a non-symlink directory");
  }
  await chmod(directory, 0o700);
}

async function inspectRequestedFile(filePath, maxBytes) {
  let info;
  try { info = await lstat(filePath); } catch (cause) {
    throw new SessionArtifactPublisherError("FILE_NOT_FOUND", "the requested export file does not exist", { cause });
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new SessionArtifactPublisherError("UNSAFE_PATH", "the requested export must be a non-symlink regular file");
  }
  if (info.size > maxBytes) throw new SessionArtifactPublisherError("FILE_TOO_LARGE", "the requested export exceeds the upload limit");
}

async function readOriginalBytes(filePath, expectedSize, maxBytes) {
  let descriptor;
  try {
    descriptor = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (cause) {
    throw new SessionArtifactPublisherError("UNSAFE_PATH", "the requested export could not be opened safely", { cause });
  }
  try {
    const opened = await descriptor.stat();
    const before = await lstat(filePath);
    if (!opened.isFile() || before.isSymbolicLink() || !before.isFile()
      || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new SessionArtifactPublisherError("CONTENT_CHANGED", "the requested export changed while opening");
    }
    if (opened.size !== expectedSize) throw new SessionArtifactPublisherError("CONTENT_CHANGED", "the registered export size changed");
    if (opened.size > maxBytes) throw new SessionArtifactPublisherError("FILE_TOO_LARGE", "the requested export exceeds the upload limit");
    const bytes = Buffer.alloc(opened.size);
    let read = 0;
    while (read < bytes.length) {
      const chunk = await descriptor.read(bytes, read, bytes.length - read, read);
      if (chunk.bytesRead === 0) break;
      read += chunk.bytesRead;
    }
    const extra = await descriptor.read(Buffer.alloc(1), 0, 1, bytes.length);
    const [afterDescriptor, afterPath] = await Promise.all([descriptor.stat(), lstat(filePath)]);
    if (read !== opened.size || extra.bytesRead !== 0 || afterDescriptor.size !== opened.size
      || afterDescriptor.mtimeMs !== opened.mtimeMs || afterDescriptor.ctimeMs !== opened.ctimeMs
      || afterPath.isSymbolicLink() || !afterPath.isFile()
      || afterPath.dev !== opened.dev || afterPath.ino !== opened.ino) {
      throw new SessionArtifactPublisherError("CONTENT_CHANGED", "the requested export changed while reading");
    }
    return bytes;
  } finally {
    await descriptor.close();
  }
}

function extractFileIds(response) {
  const candidates = Array.isArray(response.files) ? response.files : response.file ? [response.file] : [];
  return [...new Set(candidates.map((file) => file?.id).filter((id) => /^(?:F[A-Z0-9]{1,63}|f_[A-Za-z0-9_-]{6,64})$/.test(id ?? "")))];
}

function nativeKey(identity) {
  return createHash("sha256").update(NATIVE_FIELDS.map((field) => identity[field]).join("\0")).digest("hex");
}

function requiredSafeString(value, label, maxLength) {
  if (typeof value !== "string" || !value || value.length > maxLength || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SessionArtifactPublisherError("INVALID_INPUT", `${label} must be a non-empty safe string`);
  }
  return value;
}
