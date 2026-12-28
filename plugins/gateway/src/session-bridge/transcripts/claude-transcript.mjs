import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { TextDecoder } from "node:util";

const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 256 * 1024;
const DEFAULT_MAX_EVENTS = 256;
const ANCHOR_BYTES = 64;
const INTERRUPTED_REQUEST_RE = /^\[Request interrupted\b/i;

function readerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function integer(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw readerError("INVALID_ARGUMENT", `${name} must be an integer from ${min} through ${max}`);
  }
  return value;
}

function recordSessionId(row) {
  return row?.sessionId ?? row?.session_id ?? null;
}

function isMainChain(row) {
  return row?.isSidechain !== true && row?.isMeta !== true && !row?.agentId && !row?.agent_id;
}

function contentBlocks(row) {
  const content = row?.message?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function publicText(row) {
  return contentBlocks(row)
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function isHumanPrompt(row) {
  if (row?.type !== "user" || !isMainChain(row)) return false;
  if (row?.message?.role && row.message.role !== "user") return false;
  if (row?.userType && row.userType !== "external") return false;
  const blocks = contentBlocks(row);
  if (blocks.some((block) => block?.type === "tool_result")) return false;
  const text = publicText(row);
  return text.length > 0 && !INTERRUPTED_REQUEST_RE.test(text);
}

function isPublicAssistant(row) {
  if (row?.type !== "assistant" || !isMainChain(row)) return false;
  if (row?.message?.role && row.message.role !== "assistant") return false;
  return publicText(row).length > 0;
}

function isTerminalAssistant(row) {
  return (
    row?.message?.stop_reason === "end_turn" &&
    !contentBlocks(row).some((block) => block?.type === "tool_use")
  );
}

function isSuccessfulStopSummary(row, cursor) {
  return (
    row?.type === "system" &&
    row?.subtype === "stop_hook_summary" &&
    isMainChain(row) &&
    (row.hookLabel === undefined || row.hookLabel === "Stop") &&
    row.preventedContinuation === false &&
    typeof row.parentUuid === "string" &&
    cursor.lastAssistant?.messageId === row.parentUuid &&
    cursor.lastAssistant.terminal === true &&
    cursor.lastAssistant.offset > cursor.lastHumanOffset &&
    cursor.lastFinalMessageId !== row.parentUuid
  );
}

function messageId(row, lineStart) {
  return String(row?.uuid ?? row?.message?.id ?? `line:${lineStart}`);
}

function initialCursor(reader, identity) {
  return {
    version: 1,
    sessionId: reader.sessionId,
    transcriptPath: reader.transcriptPath,
    dev: String(identity.dev),
    ino: String(identity.ino),
    offset: 0,
    anchor: null,
    skipUntilNewline: false,
    lastHumanOffset: -1,
    lastAssistant: null,
    lastFinalMessageId: null,
  };
}

async function anchorAt(file, offset) {
  if (offset === 0) return null;
  const length = Math.min(ANCHOR_BYTES, offset);
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await file.read(buffer, 0, length, offset - length);
  if (bytesRead !== length) throw readerError("TRANSCRIPT_CHANGED", "could not verify transcript cursor anchor");
  return { length, sha256: createHash("sha256").update(buffer).digest("hex") };
}

function sameAnchor(left, right) {
  return left?.length === right?.length && left?.sha256 === right?.sha256;
}

function validateCursor(reader, cursor) {
  if (!cursor || typeof cursor !== "object") throw readerError("INVALID_CURSOR", "cursor must be an object");
  if (cursor.version !== 1) throw readerError("INVALID_CURSOR", "unsupported cursor version");
  if (cursor.sessionId !== reader.sessionId || cursor.transcriptPath !== reader.transcriptPath) {
    throw readerError("CURSOR_MISMATCH", "cursor is pinned to a different session or transcript");
  }
  if (typeof cursor.dev !== "string" || typeof cursor.ino !== "string") {
    throw readerError("INVALID_CURSOR", "cursor file identity is missing");
  }
  integer(cursor.offset, "cursor.offset");
  if (typeof cursor.skipUntilNewline !== "boolean") {
    throw readerError("INVALID_CURSOR", "cursor.skipUntilNewline must be boolean");
  }
  if (cursor.offset === 0) {
    if (cursor.anchor !== null) throw readerError("INVALID_CURSOR", "zero-offset cursor cannot have an anchor");
  } else if (
    !cursor.anchor ||
    !Number.isSafeInteger(cursor.anchor.length) ||
    cursor.anchor.length < 1 ||
    cursor.anchor.length !== Math.min(ANCHOR_BYTES, cursor.offset) ||
    !/^[a-f0-9]{64}$/.test(cursor.anchor.sha256)
  ) {
    throw readerError("INVALID_CURSOR", "cursor anchor is invalid");
  }
  if (!Number.isSafeInteger(cursor.lastHumanOffset) || cursor.lastHumanOffset < -1 || cursor.lastHumanOffset > cursor.offset) {
    throw readerError("INVALID_CURSOR", "cursor.lastHumanOffset is invalid");
  }
  if (cursor.lastAssistant !== null && (
    typeof cursor.lastAssistant?.messageId !== "string" ||
    !Number.isSafeInteger(cursor.lastAssistant?.offset) ||
    cursor.lastAssistant.offset < 0 ||
    cursor.lastAssistant.offset > cursor.offset ||
    typeof cursor.lastAssistant?.terminal !== "boolean"
  )) {
    throw readerError("INVALID_CURSOR", "cursor.lastAssistant is invalid");
  }
  if (cursor.lastFinalMessageId !== null && typeof cursor.lastFinalMessageId !== "string") {
    throw readerError("INVALID_CURSOR", "cursor.lastFinalMessageId is invalid");
  }
}

function validateBoundary(reader, boundary, completeThrough) {
  if (!boundary) return null;
  if (
    boundary.hookEventName !== "Stop" ||
    boundary.successful !== true ||
    boundary.agentId ||
    boundary.agent_id
  ) {
    throw readerError("INVALID_BOUNDARY", "final boundary must be a successful main-agent Stop hook");
  }
  if (boundary.sessionId !== reader.sessionId) {
    throw readerError("SESSION_MISMATCH", "Stop boundary session does not match the pinned transcript");
  }
  if (boundary.transcriptPath !== reader.transcriptPath) {
    throw readerError("TRANSCRIPT_MISMATCH", "Stop boundary transcript path does not match the pinned transcript");
  }
  integer(boundary.throughOffset, "boundary.throughOffset", { max: completeThrough });
  return boundary;
}

async function endsWithNewline(file, size) {
  if (size === 0) return true;
  const byte = Buffer.allocUnsafe(1);
  const { bytesRead } = await file.read(byte, 0, 1, size - 1);
  return bytesRead === 1 && byte[0] === 0x0a;
}

export class ClaudeTranscriptReader {
  constructor({
    sessionId,
    transcriptPath,
    maxReadBytes = DEFAULT_MAX_READ_BYTES,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    maxEvents = DEFAULT_MAX_EVENTS,
    fileSystem = { lstat, open },
  }) {
    if (typeof sessionId !== "string" || !sessionId) {
      throw readerError("INVALID_ARGUMENT", "sessionId is required");
    }
    if (typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath)) {
      throw readerError("INVALID_ARGUMENT", "transcriptPath must be absolute");
    }
    if (path.basename(transcriptPath, ".jsonl") !== sessionId || path.extname(transcriptPath) !== ".jsonl") {
      throw readerError("TRANSCRIPT_MISMATCH", "transcript filename must exactly match the pinned sessionId");
    }
    this.sessionId = sessionId;
    this.transcriptPath = path.normalize(transcriptPath);
    this.maxReadBytes = integer(maxReadBytes, "maxReadBytes", { min: 1 });
    this.maxLineBytes = integer(maxLineBytes, "maxLineBytes", { min: 1, max: this.maxReadBytes });
    this.maxEvents = integer(maxEvents, "maxEvents", { min: 2 });
    this.fileSystem = fileSystem;
  }

  async poll(cursor, { boundary } = {}) {
    const before = await this.fileSystem.lstat(this.transcriptPath);
    if (before.isSymbolicLink() || !before.isFile()) {
      throw readerError("INVALID_TRANSCRIPT_FILE", "transcript path must be a non-symlink regular file");
    }
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const file = await this.fileSystem.open(this.transcriptPath, flags);
    try {
      const stats = await file.stat();
      if (!stats.isFile()) {
        throw readerError("INVALID_TRANSCRIPT_FILE", "opened transcript must be a regular file");
      }
      if (String(before.dev) !== String(stats.dev) || String(before.ino) !== String(stats.ino)) {
        throw readerError("TRANSCRIPT_CHANGED", "transcript changed between validation and open");
      }
      const identity = { dev: stats.dev, ino: stats.ino };
      let next = cursor ? structuredClone(cursor) : initialCursor(this, identity);
      if (cursor) validateCursor(this, next);

      const identityChanged = String(identity.dev) !== next.dev || String(identity.ino) !== next.ino;
      const currentAnchor = !identityChanged && stats.size >= next.offset
        ? await anchorAt(file, next.offset)
        : null;
      const truncated = !identityChanged && (
        stats.size < next.offset ||
        (next.anchor && !sameAnchor(next.anchor, currentAnchor))
      );
      if (identityChanged || truncated) {
        const complete = await endsWithNewline(file, stats.size);
        next = {
          ...initialCursor(this, identity),
          offset: stats.size,
          anchor: await anchorAt(file, stats.size),
          skipUntilNewline: !complete,
        };
        if (boundary) validateBoundary(this, boundary, Number.MAX_SAFE_INTEGER);
        return {
          events: [],
          diagnostics: [],
          cursor: next,
          hasMore: false,
          reset: { reason: identityChanged ? "rotation" : "truncation" },
        };
      }

      const startingOffset = next.offset;
      const checkedBoundaryAtFile = validateBoundary(this, boundary, stats.size);
      if (checkedBoundaryAtFile && checkedBoundaryAtFile.throughOffset < startingOffset) {
        throw readerError("INVALID_BOUNDARY", "Stop boundary is behind the current cursor");
      }
      const readThrough = checkedBoundaryAtFile?.throughOffset ?? stats.size;
      const available = Math.max(0, readThrough - next.offset);
      const readLength = Math.min(available, this.maxReadBytes);
      const buffer = Buffer.allocUnsafe(readLength);
      const { bytesRead } = readLength
        ? await file.read(buffer, 0, readLength, next.offset)
        : { bytesRead: 0 };
      const chunk = buffer.subarray(0, bytesRead);
      const events = [];
      const diagnostics = [];
      let consumed = 0;
      let scanStart = 0;

      if (next.skipUntilNewline) {
        const newline = chunk.indexOf(0x0a);
        if (newline === -1) {
          next.offset += bytesRead;
          next.anchor = await anchorAt(file, next.offset);
          return { events, diagnostics, cursor: next, hasMore: stats.size > next.offset, reset: null };
        }
        consumed = newline + 1;
        scanStart = consumed;
        next.skipUntilNewline = false;
      }

      while (scanStart < chunk.length) {
        const newline = chunk.indexOf(0x0a, scanStart);
        if (newline === -1) {
          if (chunk.length - scanStart >= this.maxLineBytes) {
            diagnostics.push({ code: "LINE_TOO_LARGE", offset: next.offset + scanStart });
            consumed = chunk.length;
            next.skipUntilNewline = true;
          }
          break;
        }
        const lineLength = newline - scanStart;
        const lineStart = next.offset + scanStart;
        const lineEnd = next.offset + newline + 1;
        if (lineLength > this.maxLineBytes) {
          diagnostics.push({ code: "LINE_TOO_LARGE", offset: lineStart });
          consumed = newline + 1;
          scanStart = consumed;
          continue;
        }

        let row;
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(chunk.subarray(scanStart, newline));
          row = text.trim() ? JSON.parse(text) : null;
        } catch {
          diagnostics.push({ code: "MALFORMED_ROW", offset: lineStart });
          consumed = newline + 1;
          scanStart = consumed;
          continue;
        }

        const rowSessionId = recordSessionId(row);
        if (rowSessionId && rowSessionId !== this.sessionId) {
          throw readerError("SESSION_MISMATCH", `transcript row at byte ${lineStart} belongs to another session`);
        }

        let event = null;
        if (isHumanPrompt(row)) {
          event = { type: "input", messageId: messageId(row, lineStart), text: publicText(row), offset: lineEnd };
        } else if (isPublicAssistant(row)) {
          event = {
            type: "output",
            phase: "commentary",
            messageId: messageId(row, lineStart),
            text: publicText(row),
            offset: lineEnd,
          };
          if (typeof row.message.model === 'string') {
            const usage = row.message.usage ?? {};
            const values = [usage.input_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0, usage.output_tokens];
            event.metadata = { model: row.message.model.slice(0, 120) };
            if (typeof row.effort === 'string') event.metadata.effort = row.effort.slice(0, 32);
            if (values.every((n) => Number.isSafeInteger(n) && n >= 0)) {
              event.metadata.usage = { input: values[0] + values[1] + values[2], output: values[3] };
              event.metadata.context = { used: values.reduce((a, b) => a + b, 0), estimated: true };
            }
          }
        } else if (isSuccessfulStopSummary(row, next)) {
          event = { type: "final", messageId: row.parentUuid, offset: lineEnd };
        }
        if (event && events.length >= this.maxEvents) break;
        if (event && Number.isFinite(Date.parse(row.timestamp))) event.at = Date.parse(row.timestamp);
        if (event) events.push(event);

        consumed = newline + 1;
        scanStart = consumed;
        if (event?.type === "input") {
          next.lastHumanOffset = lineEnd;
          next.lastAssistant = null;
        } else if (event?.type === "output") {
          next.lastAssistant = {
            messageId: event.messageId,
            offset: lineEnd,
            terminal: isTerminalAssistant(row),
          };
        } else if (event?.type === "final") {
          next.lastFinalMessageId = event.messageId;
        }
      }

      next.offset += consumed;
      next.anchor = await anchorAt(file, next.offset);
      const checkedBoundary = checkedBoundaryAtFile?.throughOffset <= next.offset
        ? checkedBoundaryAtFile
        : null;
      if (
        checkedBoundary &&
        next.lastAssistant &&
        next.lastAssistant.offset <= checkedBoundary.throughOffset &&
        next.lastAssistant.offset > next.lastHumanOffset &&
        next.lastAssistant.messageId !== next.lastFinalMessageId
      ) {
        if (events.length < this.maxEvents) {
          events.push({ type: "final", messageId: next.lastAssistant.messageId, offset: checkedBoundary.throughOffset });
          next.lastFinalMessageId = next.lastAssistant.messageId;
        } else {
          diagnostics.push({ code: "FINAL_DEFERRED", offset: checkedBoundary.throughOffset });
        }
      }

      return {
        events,
        diagnostics,
        cursor: next,
        hasMore: stats.size > next.offset,
        reset: null,
      };
    } finally {
      await file.close();
    }
  }
}

export default ClaudeTranscriptReader;
