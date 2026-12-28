import { timingSafeEqual } from "node:crypto";
import { access, chmod, constants, lstat, mkdir, realpath, stat, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

const PROTOCOL_VERSION = 1;
const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MANIFEST_ENTRY_TYPE = "stranger-agents-session-bridge-files";
const MAX_CACHED_OUTCOMES = 256;

function constantTimeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function textFromAssistant(message) {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function imageSummary(images) {
  return Array.isArray(images)
    ? images.map((image) => ({
        mimeType: image?.mimeType ?? null,
        bytes: typeof image?.data === "string" ? Buffer.byteLength(image.data, "base64") : null,
      }))
    : [];
}

function normalizeFiles(files) {
  if (files === undefined) return [];
  if (!Array.isArray(files)) throw new Error("files must be an array");

  return files.map((file, index) => {
    if (!file || typeof file !== "object" || typeof file.path !== "string") {
      throw new Error(`files[${index}].path must be a string`);
    }
    if (!path.isAbsolute(file.path)) {
      throw new Error(`files[${index}].path must be absolute`);
    }
    return {
      path: path.normalize(file.path),
      ...(typeof file.name === "string" && file.name ? { name: file.name } : {}),
      ...(typeof file.mediaType === "string" && file.mediaType ? { mediaType: file.mediaType } : {}),
    };
  });
}

function normalizeContent(content, files) {
  const parts = [];
  if (typeof content === "string") {
    parts.push({ type: "text", text: content });
  } else if (Array.isArray(content)) {
    for (const [index, part] of content.entries()) {
      if (part?.type === "text" && typeof part.text === "string") {
        parts.push({ type: "text", text: part.text });
      } else if (
        part?.type === "image" &&
        typeof part.mediaType === "string" &&
        typeof part.data === "string"
      ) {
        parts.push({
          type: "image",
          mimeType: part.mediaType,
          data: part.data,
        });
      } else {
        throw new Error(`content[${index}] must be a text or base64 image block`);
      }
    }
  } else {
    throw new Error("content must be a string or an array");
  }

  if (files.length > 0) {
    parts.push({
      type: "text",
      text: `Attached session-owned files (absolute paths):\n${JSON.stringify(files.map((file) => file.path))}`,
    });
  }

  if (parts.length === 0) throw new Error("input content is empty");
  return parts;
}

function sessionIdentity(pi, ctx, env) {
  return {
    id: ctx.sessionManager.getSessionId(),
    file: ctx.sessionManager.getSessionFile() ?? null,
    name: pi.getSessionName?.() ?? ctx.sessionManager.getSessionName?.() ?? null,
    cwd: ctx.cwd,
    herdr: {
      paneId: env.HERDR_PANE_ID ?? null,
      terminalId: env.HERDR_TERMINAL_ID ?? env.PI_SESSION_BRIDGE_TERMINAL_ID ?? null,
      workspaceId: env.HERDR_WORKSPACE_ID ?? null,
      tabId: env.HERDR_TAB_ID ?? null,
    },
  };
}

export class PiSessionBridge {
  constructor(pi, options = {}) {
    this.pi = pi;
    this.env = options.env ?? process.env;
    this.socketPath = options.socketPath ?? this.env.PI_SESSION_BRIDGE_SOCKET;
    this.token = options.token ?? this.env.PI_SESSION_BRIDGE_TOKEN;
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.net = options.net ?? net;
    this.fs = options.fs ?? { access, chmod, constants, lstat, mkdir, realpath, stat, unlink };
    this.server = null;
    this.clients = new Set();
    this.ctx = null;
    this.createdSocket = false;
    this.manifest = new Map();
    this.inputChain = Promise.resolve();
    this.generation = 0;
    this.closing = false;
    this.finalCandidates = [];
    this.startupPending = false;
    this.abortOnAgentStart = false;
    this.pendingStartInputs = [];
    this.progress = {};
    this.activeTools = new Map();
  }

  register() {
    this.pi.on("session_start", async (_event, ctx) => {
      if (ctx.mode !== "tui") {
        throw new Error(`Pi session bridge requires tui mode (received ${String(ctx.mode)})`);
      }
      this.closing = false;
      this.progress = {};
      this.activeTools.clear();
      this.ctx = ctx;
      this.finalCandidates = [];
      this.abortOnAgentStart = false;
      this.restoreManifest(ctx);
      await this.start();
    });
    this.pi.on("session_info_changed", (_event, ctx) => {
      this.ctx = ctx;
      this.broadcast({ type: "session", session: sessionIdentity(this.pi, ctx, this.env) });
    });
    this.pi.on("input", (event, ctx) => {
      this.ctx = ctx;
      this.broadcast({
        type: "input",
        source: event.source,
        deliverAs: event.streamingBehavior ?? null,
        text: event.text,
        images: imageSummary(event.images),
      });
    });
    this.pi.on("agent_start", (_event, ctx) => {
      this.ctx = ctx;
      this.progress = { turnStartedAt: Date.now(), tools: {} };
      this.activeTools.clear();
      this.broadcast({ type: "state", state: "working" });
      if (this.abortOnAgentStart) {
        this.abortOnAgentStart = false;
        this.startupPending = false;
        this.cancelPendingStartInputs("aborted");
        ctx.abort();
        return;
      }
      this.flushPendingStartInputs();
    });
    this.pi.on("agent_settled", (_event, ctx) => {
      this.ctx = ctx;
      if (this.startupPending) {
        this.startupPending = false;
        this.cancelPendingStartInputs("native_settled_without_start");
      }
      this.abortOnAgentStart = false;
      for (const candidate of this.finalCandidates.splice(0)) {
        this.broadcast({
          type: "output",
          phase: "final",
          messageId: String(candidate.timestamp ?? "unknown"),
          text: textFromAssistant(candidate),
          stopReason: candidate.stopReason,
        });
      }
      this.progress.turnFinishedAt = Date.now();
      this.activeTools.clear();
      this.broadcast({ type: "state", state: "idle", pending: ctx.hasPendingMessages() });
    });
    this.pi.on('tool_execution_start', (event, ctx) => {
      this.ctx = ctx;
      const category = ({ bash: 'command', read: 'read', write: 'write', edit: 'edit', grep: 'search', find: 'search' })[event.toolName] ?? 'tool';
      this.progress.tools ??= {};
      this.progress.tools[category] = (this.progress.tools[category] ?? 0) + 1;
      this.activeTools.set(event.toolCallId, category);
    });
    this.pi.on('tool_execution_end', (event, ctx) => {
      this.ctx = ctx;
      this.activeTools.delete(event.toolCallId);
    });
    this.pi.on("message_update", (event, ctx) => {
      this.ctx = ctx;
      if (event.assistantMessageEvent?.type !== "text_delta") return;
      const text = event.assistantMessageEvent.delta;
      if (typeof text === "string" && text) {
        this.broadcast({
          type: "output_delta",
          messageId: String(event.message?.timestamp ?? event.assistantMessageEvent.partial?.timestamp ?? "unknown"),
          text,
        });
      }
    });
    this.pi.on("message_end", (event, ctx) => {
      this.ctx = ctx;
      const text = textFromAssistant(event.message);
      if (text && event.message?.stopReason === "toolUse") {
        this.broadcast({
          type: "output",
          phase: "commentary",
          messageId: String(event.message.timestamp ?? "unknown"),
          text,
        });
      } else if (text && event.message?.stopReason === "stop") {
        const messageId = String(event.message.timestamp ?? "unknown");
        if (!this.finalCandidates.some((candidate) => String(candidate.timestamp ?? "unknown") === messageId)) {
          this.finalCandidates.push(event.message);
        }
      } else if (["error", "length", "aborted", "deferred"].includes(event.message?.stopReason)) {
        const messageId = String(event.message.timestamp ?? "unknown");
        this.finalCandidates = this.finalCandidates.filter(
          (candidate) => String(candidate.timestamp ?? "unknown") !== messageId,
        );
        this.broadcast({
          type: "output_status",
          status: event.message.stopReason === "aborted" ? "aborted" : "error",
          messageId: String(event.message.timestamp ?? "unknown"),
          stopReason: event.message.stopReason,
        });
      }
    });
    this.pi.on("session_shutdown", async (event) => {
      this.closing = true;
      this.generation += 1;
      if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
        this.broadcast({
          type: "disconnect",
          reason: "session_switch",
          targetSessionFile: event.targetSessionFile ?? null,
        });
      } else {
        this.broadcast({ type: "disconnect", reason: event.reason });
      }
      await this.stop();
    });
  }

  restoreManifest(ctx) {
    this.manifest.clear();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry?.type !== "custom" || entry.customType !== MANIFEST_ENTRY_TYPE) continue;
      for (const file of entry.data?.files ?? []) {
        try {
          const [normalized] = normalizeFiles([file]);
          this.manifest.set(normalized.path, normalized);
        } catch {
          // Ignore malformed historical extension state.
        }
      }
    }
  }

  capabilities() {
    return {
      protocol: PROTOCOL_VERSION,
      input: ["text", "image", "file_path"],
      delivery: ["steer", "followUp"],
      controls: ["abort", "status"],
      output: ["commentary", "final", "status", "submitted_input", "input_status", "state"],
      streaming: ["output_delta"],
      scope: "authenticated_local",
      abort: "current_operation_and_pre_abort_bridge_queue",
      deduplication: "bounded_per_connection",
    };
  }

  readyFrame() {
    return {
      type: "ready",
      protocol: PROTOCOL_VERSION,
      session: sessionIdentity(this.pi, this.ctx, this.env),
      files: [...this.manifest.values()],
      capabilities: this.capabilities(),
    };
  }

  async start() {
    if (this.server) return;
    if (!this.socketPath || !path.isAbsolute(this.socketPath)) {
      throw new Error("PI_SESSION_BRIDGE_SOCKET must be an absolute path");
    }
    if (!this.token) throw new Error("PI_SESSION_BRIDGE_TOKEN is required");

    await this.fs.mkdir(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    try {
      await this.fs.lstat(this.socketPath);
      throw new Error(`session bridge socket already exists: ${this.socketPath}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }

    this.server = this.net.createServer((socket) => this.accept(socket));
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server?.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server?.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.socketPath);
    });
    this.createdSocket = true;
    await this.fs.chmod(this.socketPath, 0o600);
  }

  accept(socket) {
    const client = { socket, authenticated: false, buffer: "", outcomes: new Map() };
    this.clients.add(client);
    socket.setEncoding("utf8");
    socket.on("data", (data) => this.consume(client, data));
    socket.on("error", () => this.clients.delete(client));
    socket.on("close", () => this.clients.delete(client));
  }

  consume(client, data) {
    client.buffer += data;
    if (Buffer.byteLength(client.buffer) > this.maxFrameBytes) {
      client.socket.destroy(new Error("frame too large"));
      return;
    }
    let newline;
    while ((newline = client.buffer.indexOf("\n")) !== -1) {
      const line = client.buffer.slice(0, newline);
      client.buffer = client.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        this.send(client, { type: "error", error: "invalid_json" });
        client.socket.end();
        return;
      }
      void this.handleDeduplicated(client, frame);
    }
  }

  async handleDeduplicated(client, frame) {
    if (!client.authenticated || frame?.type === "hello") {
      await this.handle(client, frame);
      return;
    }
    const id = frame?.id;
    if (typeof id !== "string" || !id) {
      await this.handle(client, frame);
      return;
    }
    const prior = client.outcomes.get(id);
    if (prior) {
      this.send(client, await prior);
      return;
    }
    const outcome = this.commandOutcome(frame);
    client.outcomes.set(id, outcome);
    if (client.outcomes.size > MAX_CACHED_OUTCOMES) {
      client.outcomes.delete(client.outcomes.keys().next().value);
    }
    this.send(client, await outcome);
  }

  async handle(client, frame) {
    if (!client.authenticated) {
      if (
        frame?.type !== "hello" ||
        frame.protocol !== PROTOCOL_VERSION ||
        !constantTimeEqual(frame.token ?? "", this.token)
      ) {
        this.send(client, { type: "error", error: "authentication_failed" });
        client.socket.end();
        return;
      }
      client.authenticated = true;
      this.send(client, this.readyFrame());
      return;
    }

    const outcome = await this.commandOutcome(frame);
    this.send(client, outcome);
  }

  async commandOutcome(frame) {
    const id = frame?.id;
    try {
      if (typeof id !== "string" || !id) throw new Error("id is required");
      if (frame.type === "status") {
        await this.inputChain;
        return {
          type: "response",
          id,
          ok: true,
          result: {
            ...this.progress,
            operationLabel: ({ command: 'command', read: 'read file', write: 'write file', edit: 'edit file', search: 'search', tool: 'tool' })[[...this.activeTools.values()].at(-1)],
            model: this.ctx.model?.id,
            effort: this.pi.getThinkingLevel?.(),
            context: (() => {
              const usage = this.ctx.getContextUsage?.();
              return usage ? { used: usage.tokens, capacity: usage.contextWindow } : undefined;
            })(),
            idle: this.ctx.isIdle(),
            pending: this.ctx.hasPendingMessages(),
            startupPending: this.startupPending,
            bufferedInputs: this.pendingStartInputs.length,
            session: sessionIdentity(this.pi, this.ctx, this.env),
            files: [...this.manifest.values()],
          },
        };
      }
      if (frame.type === "abort") {
        this.assertSession(frame);
        const startupWasPending = this.startupPending;
        this.generation += 1;
        this.startupPending = false;
        this.abortOnAgentStart = startupWasPending;
        this.cancelPendingStartInputs("aborted");
        this.ctx.abort();
        return { type: "response", id, ok: true, result: { accepted: true } };
      }
      if (frame.type === "input") {
        this.assertSession(frame);
        const generation = this.generation;
        const outcome = this.inputChain.then(() => this.acceptInput(frame, generation));
        this.inputChain = outcome.catch(() => {});
        return await outcome;
      }
      throw new Error(`unsupported command: ${String(frame.type)}`);
    } catch (error) {
      return {
        type: "response",
        id: typeof id === "string" ? id : null,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  assertSession(frame) {
    const current = this.ctx.sessionManager.getSessionId();
    if (frame.sessionId !== current) {
      throw new Error(`stale_session: expected ${current}`);
    }
  }

  async acceptInput(frame, generation) {
    if (this.closing || generation !== this.generation) throw new Error("session_closing");
    this.assertSession(frame);
    if (frame.deliverAs !== "steer" && frame.deliverAs !== "followUp") {
      throw new Error("deliverAs must be steer or followUp");
    }
    const requestedFiles = normalizeFiles(frame.files);
    const files = [];
    for (const file of requestedFiles) {
      await this.fs.access(file.path, this.fs.constants.R_OK);
      const fileStat = await this.fs.stat(file.path);
      if (!fileStat.isFile()) throw new Error(`file path is not a regular file: ${file.path}`);
      const canonicalPath = await this.fs.realpath(file.path);
      files.push({ ...file, path: canonicalPath });
    }
    if (this.closing || generation !== this.generation) throw new Error("session_closing");
    this.assertSession(frame);
    const content = normalizeContent(frame.content, files);
    for (const file of files) this.manifest.set(file.path, file);
    if (files.length > 0) {
      this.pi.appendEntry(MANIFEST_ENTRY_TYPE, { files: [...this.manifest.values()] });
    }
    if (this.startupPending) {
      this.pendingStartInputs.push({ frame, content });
      return {
        type: "response",
        id: frame.id,
        ok: true,
        result: {
          dispatched: false,
          buffered: true,
          admission: "pending_agent_start",
          deliverAs: frame.deliverAs,
          files,
        },
      };
    }

    const startsIdle = this.ctx.isIdle();
    if (startsIdle) { this.startupPending = true; this.progress = { turnStartedAt: Date.now(), tools: {} }; }
    try {
      this.pi.sendUserMessage(content, { deliverAs: frame.deliverAs });
    } catch (error) {
      if (startsIdle) this.startupPending = false;
      throw error;
    }
    return {
      type: "response",
      id: frame.id,
      ok: true,
      result: {
        dispatched: true,
        buffered: false,
        admission: "native_dispatch_requested",
        deliverAs: frame.deliverAs,
        files,
      },
    };
  }

  flushPendingStartInputs() {
    this.startupPending = false;
    const pending = this.pendingStartInputs.splice(0);
    for (const { frame, content } of pending) {
      if (this.closing) {
        this.broadcast({ type: "input_status", id: frame.id, status: "canceled", reason: "session_closing" });
        continue;
      }
      try {
        this.pi.sendUserMessage(content, { deliverAs: frame.deliverAs });
        this.broadcast({
          type: "input_status",
          id: frame.id,
          status: "native_dispatch_requested",
          deliverAs: frame.deliverAs,
        });
      } catch (error) {
        this.broadcast({
          type: "input_status",
          id: frame.id,
          status: "native_dispatch_rejected_sync",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  cancelPendingStartInputs(reason) {
    for (const { frame } of this.pendingStartInputs.splice(0)) {
      this.broadcast({ type: "input_status", id: frame.id, status: "canceled", reason });
    }
  }

  send(client, frame) {
    if (!client.socket.destroyed) client.socket.write(`${JSON.stringify(frame)}\n`);
  }

  broadcast(frame) {
    for (const client of this.clients) {
      if (client.authenticated) this.send(client, frame);
    }
  }

  async stop() {
    this.closing = true;
    this.finalCandidates = [];
    this.startupPending = false;
    this.abortOnAgentStart = false;
    this.cancelPendingStartInputs("session_closing");
    const server = this.server;
    this.server = null;
    for (const client of this.clients) client.socket.end();
    this.clients.clear();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (this.createdSocket) {
      this.createdSocket = false;
      try {
        await this.fs.unlink(this.socketPath);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
  }
}

export function registerPiSessionBridge(pi, options) {
  const bridge = new PiSessionBridge(pi, options);
  bridge.register();
  return bridge;
}

export default function piSessionBridgeExtension(pi) {
  registerPiSessionBridge(pi);
}
