import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 512 * 1024;
const DEFAULT_MAX_EVENTS = 256;
const ANCHOR_BYTES = 64;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function boundedInteger(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw fail("INVALID_ARGUMENT", `${name} must be an integer from ${min} through ${max}`);
  }
  return value;
}

function requiredId(value, name) {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024 || /[\u0000-\u001f]/u.test(value)) {
    throw fail("INVALID_ARGUMENT", `${name} must be a non-empty safe string`);
  }
  return value;
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function initialCursor(reader, identity) {
  return {
    version: 1,
    sessionId: reader.sessionId,
    threadId: reader.threadId,
    transcriptPath: reader.transcriptPath,
    dev: String(identity.dev),
    ino: String(identity.ino),
    offset: 0,
    anchor: null,
    skipUntilNewline: false,
    verifiedSessionMeta: false,
  };
}

function validateCursor(reader, cursor) {
  if (!cursor || typeof cursor !== "object" || cursor.version !== 1) throw fail("INVALID_CURSOR", "unsupported cursor");
  if (cursor.sessionId !== reader.sessionId || cursor.threadId !== reader.threadId
    || cursor.transcriptPath !== reader.transcriptPath) {
    throw fail("CURSOR_MISMATCH", "cursor belongs to another Codex rollout");
  }
  if (typeof cursor.dev !== "string" || typeof cursor.ino !== "string") throw fail("INVALID_CURSOR", "cursor identity is missing");
  boundedInteger(cursor.offset, "cursor.offset");
  if (typeof cursor.skipUntilNewline !== "boolean" || typeof cursor.verifiedSessionMeta !== "boolean") {
    throw fail("INVALID_CURSOR", "cursor state is invalid");
  }
  if (cursor.offset === 0) {
    if (cursor.anchor !== null || cursor.verifiedSessionMeta) throw fail("INVALID_CURSOR", "zero cursor state is invalid");
  } else if (!cursor.anchor || cursor.anchor.length !== Math.min(ANCHOR_BYTES, cursor.offset)
    || !/^[a-f0-9]{64}$/u.test(cursor.anchor.sha256)) {
    throw fail("INVALID_CURSOR", "cursor anchor is invalid");
  }
}

async function anchorAt(file, offset) {
  if (offset === 0) return null;
  const length = Math.min(ANCHOR_BYTES, offset);
  const bytes = Buffer.allocUnsafe(length);
  const result = await file.read(bytes, 0, length, offset - length);
  if (result.bytesRead !== length) throw fail("TRANSCRIPT_CHANGED", "could not verify cursor anchor");
  return { length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function equalAnchor(left, right) {
  return left?.length === right?.length && left?.sha256 === right?.sha256;
}

function verifySessionMeta(row, reader) {
  if (row?.type !== "session_meta" || !row.payload || typeof row.payload !== "object") return false;
  if (row.payload.id !== reader.threadId || row.payload.session_id !== reader.sessionId) {
    throw fail("SESSION_MISMATCH", "Codex rollout metadata does not match the pinned thread/session");
  }
  return true;
}

function completedItem(row, reader, lineEnd) {
  if (row?.type !== "event_msg" || row.payload?.type !== "item_completed") return null;
  if (row.payload.thread_id !== reader.threadId) throw fail("SESSION_MISMATCH", "completed item belongs to another Codex thread");
  const item = row.payload.item;
  if (!item || typeof item !== "object") return null;
  if (typeof item.id !== "string" || item.id.length === 0 || item.id.length > 1024 || /[\u0000-\u001f]/u.test(item.id)) return null;
  const messageId = item.id;
  const at = Number.isFinite(Date.parse(row.timestamp)) ? Date.parse(row.timestamp) : undefined;
  if (item.type === "UserMessage") {
    if (!Array.isArray(item.content) || item.content.some((part) => part?.type !== "text" || typeof part.text !== "string")) return null;
    const text = item.content.map((part) => part.text).join("\n").trim();
    const clientUserMessageId = typeof item.client_id === "string" && item.client_id.length > 0
      && item.client_id.length <= 1024 && !/[\u0000-\u001f]/u.test(item.client_id) ? item.client_id : null;
    // Codex TUI-originated completed inputs have a null client_id. App-server
    // submissions carry their clientUserMessageId and remain unknown until the
    // caller's durable request ledger proves they came from Slack.
    const source = item.client_id === null || item.client_id === undefined ? "terminal" : "unknown";
    return text ? { type: "input", messageId, text, source, clientUserMessageId,
      offset: lineEnd, ...(at === undefined ? {} : { at }) } : null;
  }
  if (item.type !== "AgentMessage" || (item.phase !== "commentary" && item.phase !== "final_answer")) return null;
  if (!Array.isArray(item.content) || item.content.length === 0
    || item.content.some((part) => part?.type !== "Text" || typeof part.text !== "string")) return null;
  const text = item.content.map((part) => part.text).join("").trim();
  if (!text) return null;
  return {
    type: item.phase === "final_answer" ? "final" : "output",
    ...(item.phase === "commentary" ? { phase: "commentary" } : {}),
    messageId,
    text,
    offset: lineEnd,
    ...(at === undefined ? {} : { at }),
  };
}

/**
 * Incrementally reads a single, pinned Codex rollout. Only native completed
 * public message items are projected. Response items, model reasoning, tool
 * calls/results, task summaries, developer context, and unknown rows are never
 * emitted. Rotation/truncation resets at EOF and leaves metadata unverified,
 * so projection stays disabled until the caller pins a replacement reader;
 * historical content is never replayed.
 */
export class CodexTranscriptReader {
  constructor({
    sessionId,
    threadId = sessionId,
    transcriptPath,
    transcriptRoot,
    maxReadBytes = DEFAULT_MAX_READ_BYTES,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    maxEvents = DEFAULT_MAX_EVENTS,
    fileSystem = { lstat, open, realpath },
  } = {}) {
    this.sessionId = requiredId(sessionId, "sessionId");
    this.threadId = requiredId(threadId, "threadId");
    if (typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath)
      || typeof transcriptRoot !== "string" || !path.isAbsolute(transcriptRoot)) {
      throw fail("INVALID_ARGUMENT", "transcriptPath and transcriptRoot must be absolute");
    }
    this.transcriptPath = path.normalize(transcriptPath);
    this.transcriptRoot = path.normalize(transcriptRoot);
    if (!inside(this.transcriptRoot, this.transcriptPath)
      || !path.basename(this.transcriptPath).endsWith(`-${this.threadId}.jsonl`)) {
      throw fail("TRANSCRIPT_MISMATCH", "transcript must be inside the configured root and end with the pinned thread ID");
    }
    this.maxReadBytes = boundedInteger(maxReadBytes, "maxReadBytes", { min: 1 });
    this.maxLineBytes = boundedInteger(maxLineBytes, "maxLineBytes", { min: 1, max: this.maxReadBytes });
    this.maxEvents = boundedInteger(maxEvents, "maxEvents", { min: 1 });
    this.fileSystem = fileSystem;
  }

  async poll(cursor) {
    const [rootPath, filePath] = await Promise.all([
      this.fileSystem.realpath(this.transcriptRoot),
      this.fileSystem.realpath(this.transcriptPath),
    ]);
    if (rootPath !== this.transcriptRoot || filePath !== this.transcriptPath || !inside(rootPath, filePath)) {
      throw fail("UNSAFE_TRANSCRIPT", "Codex transcript root/path must not traverse symlinks");
    }
    const before = await this.fileSystem.lstat(this.transcriptPath);
    if (!before.isFile() || before.isSymbolicLink()) throw fail("INVALID_TRANSCRIPT_FILE", "transcript must be a regular file");
    const file = await this.fileSystem.open(this.transcriptPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stats = await file.stat();
      const [rootAfterOpen, pathAfterOpen, afterOpen] = await Promise.all([
        this.fileSystem.realpath(this.transcriptRoot),
        this.fileSystem.realpath(this.transcriptPath),
        this.fileSystem.lstat(this.transcriptPath),
      ]);
      if (rootAfterOpen !== this.transcriptRoot || pathAfterOpen !== this.transcriptPath
        || !inside(rootAfterOpen, pathAfterOpen) || afterOpen.isSymbolicLink() || !afterOpen.isFile()
        || !stats.isFile() || String(stats.dev) !== String(before.dev) || String(stats.ino) !== String(before.ino)
        || String(stats.dev) !== String(afterOpen.dev) || String(stats.ino) !== String(afterOpen.ino)) {
        throw fail("TRANSCRIPT_CHANGED", "Codex transcript changed while opening");
      }
      let next = cursor ? structuredClone(cursor) : initialCursor(this, stats);
      if (cursor) validateCursor(this, next);
      const identityChanged = next.dev !== String(stats.dev) || next.ino !== String(stats.ino);
      const currentAnchor = !identityChanged && stats.size >= next.offset ? await anchorAt(file, next.offset) : null;
      const truncated = !identityChanged && (stats.size < next.offset || (next.anchor && !equalAnchor(next.anchor, currentAnchor)));
      if (identityChanged || truncated) {
        next = { ...initialCursor(this, stats), offset: stats.size, anchor: await anchorAt(file, stats.size),
          skipUntilNewline: stats.size > 0 };
        return { events: [], diagnostics: [], cursor: next, hasMore: false,
          reset: { reason: identityChanged ? "rotation" : "truncation" } };
      }

      const length = Math.min(Math.max(0, stats.size - next.offset), this.maxReadBytes);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = length ? await file.read(buffer, 0, length, next.offset) : { bytesRead: 0 };
      const chunk = buffer.subarray(0, bytesRead);
      const events = [];
      const diagnostics = [];
      let consumed = 0;
      let scan = 0;
      if (next.skipUntilNewline) {
        const newline = chunk.indexOf(0x0a);
        if (newline === -1) {
          next.offset += bytesRead;
          next.anchor = await anchorAt(file, next.offset);
          return { events, diagnostics, cursor: next, hasMore: stats.size > next.offset, reset: null };
        }
        consumed = newline + 1;
        scan = consumed;
        next.skipUntilNewline = false;
      }
      while (scan < chunk.length) {
        const newline = chunk.indexOf(0x0a, scan);
        if (newline === -1) {
          if (chunk.length - scan >= this.maxLineBytes) {
            diagnostics.push({ code: "LINE_TOO_LARGE", offset: next.offset + scan });
            consumed = chunk.length;
            next.skipUntilNewline = true;
          }
          break;
        }
        const lineStart = next.offset + scan;
        const lineEnd = next.offset + newline + 1;
        if (newline - scan > this.maxLineBytes) {
          diagnostics.push({ code: "LINE_TOO_LARGE", offset: lineStart });
          consumed = newline + 1;
          scan = consumed;
          continue;
        }
        let row;
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(chunk.subarray(scan, newline));
          row = text.trim() ? JSON.parse(text) : null;
        } catch {
          diagnostics.push({ code: "MALFORMED_ROW", offset: lineStart });
          consumed = newline + 1;
          scan = consumed;
          continue;
        }
        if (verifySessionMeta(row, this)) next.verifiedSessionMeta = true;
        const event = completedItem(row, this, lineEnd);
        if (event && !next.verifiedSessionMeta) throw fail("UNVERIFIED_TRANSCRIPT", "public item appeared before matching session metadata");
        if (event && events.length >= this.maxEvents) break;
        if (event) events.push(event);
        consumed = newline + 1;
        scan = consumed;
      }
      next.offset += consumed;
      next.anchor = await anchorAt(file, next.offset);
      return { events, diagnostics, cursor: next, hasMore: stats.size > next.offset, reset: null };
    } finally {
      await file.close();
    }
  }
}

export default CodexTranscriptReader;
