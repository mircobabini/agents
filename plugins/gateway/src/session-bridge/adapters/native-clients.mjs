import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import path from "node:path";

import { CodexAppServerAdapter } from "./codex-app-server.mjs";
import { CodexTranscriptReader } from "../transcripts/codex-transcript.mjs";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_REPLAY_EVENTS = 512;
const DEFAULT_REPLAY_BYTES = 1024 * 1024;
const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const PUBLIC_CODEX_EVENTS = new Set([
  "submitted_input", "commentary", "commentary_delta", "final", "final_delta",
  "tool_start", "status", "turn_start", "turn_end", "error",
]);
const PUBLIC_PI_EVENTS = new Set(["input", "output", "output_delta", "output_status", "input_status", "state", "disconnect"]);

export class NativeClientError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "NativeClientError";
    this.code = code;
  }
}

/**
 * A transport-neutral client for an already-live native TUI session.
 * Replay is process-local and bounded. A cursor from another client epoch, or
 * one older than the retained buffer, returns `reset: true`; callers must take
 * a fresh snapshot and must not infer that missing output can be replayed.
 *
 * Codex 0.153.4 exposes no subscribe-only request. This client deliberately
 * avoids `thread/resume` (which may restore a non-running thread from disk): it
 * verifies `thread/loaded/list`, reads metadata for the live thread, and pins
 * that identity in the adapter. The installed server rejects both
 * `thread/read(includeTurns:true)` and `thread/turns/list`, so output is limited
 * to notifications broadcast to this initialized client. In a live 0.153.4
 * remote-TUI probe those included status but not item text; callers must expose
 * that limitation rather than claiming commentary/final mirroring support.
 */
export class NativeSessionClient extends EventEmitter {
  constructor({
    codexAdapterFactory = (options) => new CodexAppServerAdapter(options),
    piConnect = (endpoint) => net.createConnection(endpoint),
    now = () => Date.now(),
    epochFactory = randomUUID,
    requestTimeoutMs = DEFAULT_TIMEOUT_MS,
    maxReplayEvents = DEFAULT_REPLAY_EVENTS,
    maxReplayBytes = DEFAULT_REPLAY_BYTES,
    maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
  } = {}) {
    super();
    this.codexAdapterFactory = codexAdapterFactory;
    this.piConnect = piConnect;
    this.now = now;
    this.epochFactory = epochFactory;
    this.requestTimeoutMs = positiveInteger(requestTimeoutMs, "requestTimeoutMs");
    this.maxReplayEvents = positiveInteger(maxReplayEvents, "maxReplayEvents");
    this.maxReplayBytes = positiveInteger(maxReplayBytes, "maxReplayBytes");
    this.maxFrameBytes = positiveInteger(maxFrameBytes, "maxFrameBytes");
    this.descriptor = null;
    this.transport = null;
    this.unsubscribe = null;
    this.pending = new Map();
    this.buffer = "";
    this.ready = null;
    this.closed = true;
    this.epoch = null;
    this.sequence = 0;
    this.replay = [];
    this.replayBytes = 0;
    this.activeTurnId = null;
    this.recordedStableIds = new Set();
    this.nativeCapabilities = null;
    this.codexTranscript = null;
    this.codexTranscriptPath = null;
    this.lastFinal = null;
  }

  async connect(descriptor) {
    if (!this.closed) throw new NativeClientError("ALREADY_CONNECTED", "native client is already connected");
    this.descriptor = validateDescriptor(descriptor);
    this.closed = false;
    this.epoch = requiredString(this.epochFactory(), "generated replay epoch");
    this.sequence = 0;
    this.replay = [];
    this.replayBytes = 0;
    this.recordedStableIds.clear();
    try {
      if (this.descriptor.harness === "codex") await this.#connectCodex();
      else await this.#connectPi();
      return await this.snapshot();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async snapshot() {
    this.#requireConnected();
    if (this.descriptor.harness === "codex") {
      const thread = await this.#readCodexMetadata();
      const fullOutput = Boolean(this.codexTranscript);
      return { harness: "codex", native: this.descriptor.native, sessionId: this.descriptor.sessionId,
        threadId: this.descriptor.threadId, activeTurnId: this.activeTurnId, thread,
        ...(typeof thread.model === "string" ? { model: thread.model } : {}),
        ...(typeof thread.reasoningEffort === "string" ? { effort: thread.reasoningEffort } : {}),
        capabilities: ["steer", "queue", "interrupt_current"],
        outputCapabilities: fullOutput ? ["submitted_input", "commentary", "final"] : ["status"],
        fullOutputCapability: fullOutput,
        lastFinal: this.lastFinal,
        ...(fullOutput ? {} : { outputLimitation: "no pinned rollout transcript is available without thread/resume" }) };
    }
    const result = await this.#piRequest("status", {});
    this.#assertPiSession(result.session);
    return { harness: "pi", native: this.descriptor.native, sessionId: this.descriptor.sessionId,
      capabilities: piCapabilities(this.nativeCapabilities), outputCapabilities: this.nativeCapabilities?.output ?? [], ...result };
  }

  async bootstrap() {
    this.#requireConnected();
    if (this.descriptor.harness === "codex" && this.codexTranscript) {
      let cursor = null;
      for (let page = 0; page < 256; page += 1) {
        const result = await this.#pollCodexTranscript(cursor);
        cursor = result.cursor;
        this.#observeTranscriptEvents(result.events);
        if (!result.hasMore) return cursor;
      }
      throw new NativeClientError("TRANSCRIPT_LIMIT", "Codex transcript bootstrap exceeded its bounded scan");
    }
    await this.snapshot();
    if (this.descriptor.harness === "codex") return null;
    return this.#cursor();
  }

  async submit({ text, attachments = [], delivery, requestId } = {}) {
    this.#requireConnected();
    const id = requiredString(requestId, "requestId");
    const mode = validateDelivery(delivery);
    if (this.descriptor.harness === "codex") {
      await this.#readCodexMetadata();
      const options = {
        text,
        attachments,
        mode,
        expectedSessionId: this.descriptor.sessionId,
        clientUserMessageId: id,
      };
      if (mode === "steer" && this.activeTurnId) {
        options.expectedTurnId = this.activeTurnId;
      } else if (mode === "steer") {
        options.mode = "start";
      }
      const result = await this.transport.submit(this.descriptor.threadId, options);
      if (options.mode === "start" && result?.turn?.id) this.activeTurnId = result.turn.id;
      return { status: "accepted", admission: "codex_rpc_ack", requestId: id, result };
    }

    const { content, files } = piInput(text, attachments);
    const result = await this.#piRequest("input", {
      sessionId: this.descriptor.sessionId,
      deliverAs: mode === "queue" ? "followUp" : "steer",
      content,
      files,
    }, id);
    return {
      status: "scheduled",
      admission: result.buffered ? "pi_bridge_buffered" : "pi_native_dispatch_requested",
      requestId: id,
      dispatched: result.dispatched === true,
      buffered: result.buffered === true,
      result,
    };
  }

  async interrupt({ cancelQueued = true, requestId } = {}) {
    this.#requireConnected();
    const id = requiredString(requestId, "requestId");
    if (this.descriptor.harness === "codex") {
      if (cancelQueued === true) {
        throw new NativeClientError("UNSUPPORTED_CONTROL", "Codex turn interrupt does not cancel native queued submissions");
      }
      await this.#readCodexMetadata();
      if (!this.activeTurnId) throw new NativeClientError("NO_ACTIVE_TURN", "Codex interrupt requires an observed active turn");
      const result = await this.transport.interrupt(this.descriptor.threadId, {
        turnId: this.activeTurnId,
        expectedSessionId: this.descriptor.sessionId,
      });
      return { status: "accepted", admission: "codex_rpc_ack", requestId: id, result };
    }
    if (cancelQueued !== true) throw new NativeClientError("UNSUPPORTED_CONTROL", "Pi interrupt requires cancelQueued=true");
    const result = await this.#piRequest("abort", { sessionId: this.descriptor.sessionId }, id);
    return { status: "scheduled", admission: "pi_abort_requested", requestId: id, result };
  }

  async readOutput({ cursor = null } = {}) {
    this.#requireConnected();
    if (this.descriptor.harness === "codex") {
      const snapshot = await this.snapshot();
      if (!this.codexTranscript) {
        return { alive: true, reset: cursor === null ? null : { reason: "transcript_unavailable" },
          events: [], cursor: null, snapshot };
      }
      const result = await this.#pollCodexTranscript(cursor);
      this.#observeTranscriptEvents(result.events);
      return { alive: true, events: result.events, cursor: result.cursor, reset: result.reset,
        snapshot: { ...snapshot, lastFinal: this.lastFinal } };
    }
    const snapshot = await this.snapshot();
    const current = this.#cursor();
    if (cursor === null) return { alive: true, reset: false, events: this.replay.map(({ event }) => event), cursor: current, snapshot };
    if (!validCursor(cursor) || cursor.epoch !== this.epoch) return { alive: true, reset: true, events: [], cursor: current, snapshot };
    const earliest = this.replay[0]?.event.cursor.sequence ?? this.sequence + 1;
    if (cursor.sequence < earliest - 1 || cursor.sequence > this.sequence) {
      return { alive: true, reset: true, events: [], cursor: current, snapshot };
    }
    return {
      reset: false,
      alive: true,
      events: this.replay.filter(({ event }) => event.cursor.sequence > cursor.sequence).map(({ event }) => event),
      cursor: current,
      snapshot,
    };
  }

  subscribe(listener) {
    if (typeof listener !== "function") throw new NativeClientError("INVALID_INPUT", "listener must be a function");
    this.on("output", listener);
    return () => this.off("output", listener);
  }

  async close() {
    if (this.unsubscribe) this.unsubscribe();
    this.unsubscribe = null;
    const transport = this.transport;
    this.transport = null;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new NativeClientError("DISCONNECTED", "native transport closed"));
    }
    this.pending.clear();
    if (!transport) return;
    if (this.descriptor?.harness === "codex") await transport.close();
    else if (!transport.destroyed) transport.end();
  }

  async #connectCodex() {
    const adapter = this.codexAdapterFactory({ endpoint: this.descriptor.endpoint, requestTimeoutMs: this.requestTimeoutMs });
    this.transport = adapter;
    await adapter.connect();
    await adapter.requireLiveThread(this.descriptor.threadId, [this.descriptor.threadId]);
    const read = await adapter.request("thread/read", { threadId: this.descriptor.threadId, includeTurns: false });
    if (read.thread?.sessionId !== this.descriptor.sessionId || read.thread?.canAcceptDirectInput !== true) {
      throw new NativeClientError("IDENTITY_MISMATCH", "Codex live thread identity changed during read-only attach");
    }
    // Local precondition state only. No native resume/subscription request.
    adapter.attached.set(this.descriptor.threadId, this.descriptor.sessionId);
    this.codexTranscriptPath = read.thread.path ?? null;
    if (this.descriptor.codexTranscriptRoot && this.codexTranscriptPath) {
      this.codexTranscript = new CodexTranscriptReader({
        sessionId: this.descriptor.sessionId,
        threadId: this.descriptor.threadId,
        transcriptPath: this.codexTranscriptPath,
        transcriptRoot: this.descriptor.codexTranscriptRoot,
      });
      // Do not advertise full output until the pinned file and its matching
      // session metadata have passed the reader's safety checks.
      const probe = await this.codexTranscript.poll(null);
      if (!probe.cursor.verifiedSessionMeta) {
        throw new NativeClientError("UNVERIFIED_TRANSCRIPT", "Codex rollout metadata could not be verified");
      }
    }
    this.unsubscribe = adapter.subscribe(this.descriptor.threadId, (event) => this.#acceptCodexEvent(event));
  }

  async #connectPi() {
    const socket = this.piConnect(this.descriptor.endpoint);
    this.transport = socket;
    socket.setEncoding?.("utf8");
    socket.on("data", (chunk) => this.#consumePi(chunk));
    socket.on("error", (error) => this.#failPi(error));
    socket.on("close", () => this.#failPi(new NativeClientError("DISCONNECTED", "Pi bridge disconnected")));
    await waitForSocket(socket, this.requestTimeoutMs);
    this.ready = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    socket.write(`${JSON.stringify({ type: "hello", protocol: 1, token: this.descriptor.token })}\n`);
    const ready = await withTimeout(this.ready, this.requestTimeoutMs, "Pi bridge authentication timed out");
    this.#assertPiSession(ready.session);
    this.nativeCapabilities = ready.capabilities ?? null;
  }

  #consumePi(chunk) {
    this.buffer += String(chunk);
    if (Buffer.byteLength(this.buffer) > this.maxFrameBytes) {
      this.transport?.destroy(new NativeClientError("FRAME_TOO_LARGE", "Pi bridge frame exceeded limit"));
      return;
    }
    let newline;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let frame;
      try { frame = JSON.parse(line); } catch {
        this.transport?.destroy(new NativeClientError("INVALID_FRAME", "Pi bridge sent invalid JSON"));
        return;
      }
      if (frame.type === "ready") {
        if (frame.protocol !== 1) this.readyReject?.(new NativeClientError("PROTOCOL_MISMATCH", "Pi bridge protocol is not supported"));
        else this.readyResolve?.(frame);
        this.readyResolve = null;
        this.readyReject = null;
      } else if (frame.type === "response") {
        const pending = this.pending.get(frame.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.pending.delete(frame.id);
        if (frame.ok) pending.resolve(frame.result);
        else pending.reject(new NativeClientError("NATIVE_REJECTED", frame.error ?? "Pi command rejected"));
      } else if (PUBLIC_PI_EVENTS.has(frame.type)) {
        this.#record(normalizePiEvent(frame));
      }
    }
  }

  #piRequest(type, fields, requestId = randomUUID()) {
    const id = requiredString(requestId, "requestId");
    if (this.pending.has(id)) throw new NativeClientError("DUPLICATE_REQUEST", "requestId is already pending");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new NativeClientError("REQUEST_TIMEOUT", `Pi request timed out: ${type}`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.transport.write(`${JSON.stringify({ type, id, ...fields })}\n`);
    });
  }

  #failPi(error) {
    this.readyReject?.(error);
    this.readyResolve = null;
    this.readyReject = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.closed) {
      this.closed = true;
      this.emit("disconnect", error);
    }
  }

  #assertPiSession(session) {
    if (session?.id !== this.descriptor.sessionId || session?.herdr?.terminalId !== this.descriptor.native.terminalId) {
      throw new NativeClientError("IDENTITY_MISMATCH", "Pi session identity changed");
    }
  }

  #acceptCodexEvent(event) {
    if (!PUBLIC_CODEX_EVENTS.has(event?.type)) return;
    if (event.type === "turn_start") this.activeTurnId = event.turnId ?? null;
    if ((event.type === "turn_end" && (!event.turnId || event.turnId === this.activeTurnId))
      || (event.type === "status" && event.status === "idle")) this.activeTurnId = null;
    // Public Codex output comes only from the pinned completed-item rollout.
    // Notifications are retained solely for active-turn control state.
  }

  async #readCodexMetadata() {
    await this.transport.requireLiveThread(this.descriptor.threadId, [this.descriptor.threadId]);
    const read = await this.transport.request("thread/read", { threadId: this.descriptor.threadId, includeTurns: false });
    const thread = read.thread;
    if (thread?.id !== this.descriptor.threadId || thread.sessionId !== this.descriptor.sessionId
      || thread.canAcceptDirectInput !== true) {
      throw new NativeClientError("IDENTITY_MISMATCH", "Codex live thread identity changed");
    }
    if ((thread.path ?? null) !== this.codexTranscriptPath) {
      throw new NativeClientError("IDENTITY_MISMATCH", "Codex rollout path changed");
    }
    return thread;
  }

  async #pollCodexTranscript(cursor) {
    await this.#readCodexMetadata();
    return this.codexTranscript.poll(cursor);
  }

  #observeTranscriptEvents(events) {
    for (const event of events ?? []) {
      if (event?.type === "final" && typeof event.text === "string" && event.text.trim()) this.lastFinal = event.text;
    }
  }

  #record(payload, stableId = null) {
    if (stableId && this.recordedStableIds.has(stableId)) return;
    if (stableId) this.recordedStableIds.add(stableId);
    const sequence = ++this.sequence;
    const cursor = { epoch: this.epoch, sequence };
    const event = { ...payload, nativeEventId: stableId ?? `${this.epoch}:${sequence}`, cursor, observedAtMs: this.now() };
    const bytes = Buffer.byteLength(JSON.stringify(event));
    this.replay.push({ event, bytes, stableId });
    this.replayBytes += bytes;
    while (this.replay.length > this.maxReplayEvents || this.replayBytes > this.maxReplayBytes) {
      const removed = this.replay.shift();
      this.replayBytes -= removed.bytes;
      if (removed.stableId) this.recordedStableIds.delete(removed.stableId);
    }
    this.emit("output", event);
  }

  #cursor() { return { epoch: this.epoch, sequence: this.sequence }; }

  #requireConnected() {
    if (this.closed || !this.transport) throw new NativeClientError("NOT_CONNECTED", "native client is not connected");
  }
}

function validateDescriptor(value) {
  if (!value || typeof value !== "object") throw new NativeClientError("INVALID_DESCRIPTOR", "descriptor is required");
  const harness = value.harness === "codex" || value.harness === "pi" ? value.harness : null;
  if (!harness) throw new NativeClientError("INVALID_DESCRIPTOR", "harness must be codex or pi");
  const native = value.native;
  if (!native || typeof native !== "object") throw new NativeClientError("INVALID_DESCRIPTOR", "native identity is required");
  const descriptor = {
    harness,
    endpoint: requiredString(value.endpoint, "endpoint"),
    sessionId: requiredString(value.sessionId, "sessionId"),
    native: {
      serverId: requiredString(native.serverId, "native.serverId"),
      terminalId: requiredString(native.terminalId, "native.terminalId"),
      nativeSessionId: requiredString(native.nativeSessionId, "native.nativeSessionId"),
    },
  };
  if (harness === "codex") {
    descriptor.threadId = requiredString(value.threadId ?? value.sessionId, "threadId");
    if (value.codexTranscriptRoot !== undefined) {
      if (typeof value.codexTranscriptRoot !== "string" || !path.isAbsolute(value.codexTranscriptRoot)) {
        throw new NativeClientError("INVALID_DESCRIPTOR", "codexTranscriptRoot must be absolute");
      }
      descriptor.codexTranscriptRoot = path.normalize(value.codexTranscriptRoot);
    }
  } else {
    if (!path.isAbsolute(descriptor.endpoint)) throw new NativeClientError("INVALID_DESCRIPTOR", "Pi endpoint must be an absolute socket path");
    descriptor.token = requiredString(value.token, "token");
  }
  return descriptor;
}

function validateDelivery(value) {
  if (value === "steer" || value === "queue" || value === "start") return value;
  throw new NativeClientError("INVALID_DELIVERY", "delivery must be start, steer, or queue");
}

function piInput(text, attachments) {
  if (text !== undefined && typeof text !== "string") throw new NativeClientError("INVALID_INPUT", "text must be a string");
  if (!Array.isArray(attachments)) throw new NativeClientError("INVALID_INPUT", "attachments must be an array");
  const content = [];
  const files = [];
  if (text?.length) content.push({ type: "text", text });
  for (const [index, attachment] of attachments.entries()) {
    if (attachment?.type === "image" && typeof attachment.data === "string" && typeof attachment.mimeType === "string") {
      content.push({ type: "image", mediaType: attachment.mimeType, data: attachment.data });
    } else if ((attachment?.type === "image" || attachment?.type === "file") && typeof attachment.path === "string" && path.isAbsolute(attachment.path)) {
      files.push({ path: path.normalize(attachment.path), ...(attachment.name ? { name: attachment.name } : {}),
        ...(attachment.mimeType ? { mediaType: attachment.mimeType } : {}) });
    } else throw new NativeClientError("INVALID_INPUT", `attachments[${index}] is not supported by Pi`);
  }
  if (content.length === 0 && files.length === 0) throw new NativeClientError("INVALID_INPUT", "submit input is empty");
  return { content, files };
}

function normalizePiEvent(frame) {
  if (frame.type === "input") return { type: "submitted_input", text: frame.text, images: frame.images,
    delivery: frame.deliverAs, source: frame.source === "interactive" ? "terminal" : "unknown" };
  if (frame.type === "output") return { type: frame.phase === "commentary" ? "commentary" : "final",
    sourceEventId: frame.messageId ?? null, text: frame.text, stopReason: frame.stopReason ?? null };
  if (frame.type === "output_delta") return { type: "output_delta", sourceEventId: frame.messageId ?? null, text: frame.text };
  if (frame.type === "output_status") return { type: "status", sourceEventId: frame.messageId ?? null,
    status: frame.status, stopReason: frame.stopReason ?? null };
  if (frame.type === "state") return { type: "status", status: frame.state, pending: frame.pending ?? null };
  if (frame.type === "input_status") return { type: "input_status", requestId: frame.id, status: frame.status,
    reason: frame.reason ?? null };
  return { type: "status", status: "disconnected", reason: frame.reason ?? null };
}

function piCapabilities(value) {
  const capabilities = [];
  if (value?.delivery?.includes("steer")) capabilities.push("steer");
  if (value?.delivery?.includes("followUp")) capabilities.push("queue");
  if (value?.controls?.includes("abort")) capabilities.push("interrupt");
  return capabilities;
}

function waitForSocket(socket, timeoutMs) {
  if (socket.readyState === "open" || socket.connecting === false) return Promise.resolve();
  return withTimeout(new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  }), timeoutMs, "Pi bridge connection timed out");
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new NativeClientError("REQUEST_TIMEOUT", message)), timeoutMs);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

function validCursor(value) {
  return value && typeof value === "object" && typeof value.epoch === "string"
    && Number.isSafeInteger(value.sequence) && value.sequence >= 0;
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096 || /[\u0000-\u001f]/u.test(value)) {
    throw new NativeClientError("INVALID_INPUT", `${label} must be a non-empty safe string`);
  }
  return value;
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new NativeClientError("INVALID_INPUT", `${label} must be positive`);
  return value;
}

export async function createNativeClient(descriptor, options) {
  const client = new NativeSessionClient(options);
  await client.connect(descriptor);
  return client;
}
