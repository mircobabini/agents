import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import WebSocket from "ws";

const OPEN = 1;
const DEFAULT_TIMEOUT_MS = 10_000;
const ATTACHMENT_ONLY_PROMPT = "Please inspect the attached input.";

export const CODEX_APP_SERVER_CAPABILITIES = Object.freeze({
  protocol: "codex-app-server-v2",
  input: ["text", "image_url", "image_path", "file_path"],
  delivery: ["start", "steer", "queue"],
  controls: ["interrupt", "snapshot"],
  output: ["submitted_input", "commentary", "final", "tool_start", "status", "turn_end", "error"],
});

function websocketUrl(endpoint) {
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    throw new Error("Codex app-server endpoint is required");
  }
  if (endpoint.startsWith("unix://")) {
    const socketPath = endpoint.slice("unix://".length);
    if (!path.isAbsolute(socketPath)) throw new Error("Codex Unix endpoint must be absolute");
    return `ws+unix://${socketPath}:/rpc`;
  }
  if (endpoint.startsWith("ws://") || endpoint.startsWith("wss://")) {
    const url = new URL(endpoint);
    if (url.pathname === "/") url.pathname = "/rpc";
    return url.toString();
  }
  throw new Error("Codex endpoint must use unix://, ws://, or wss://");
}

function requireAllowedIds(allowedSessionIds) {
  const ids = new Set(allowedSessionIds ?? []);
  if (ids.size === 0) throw new Error("allowedSessionIds must contain a live Herdr session id");
  return ids;
}

function inputItems(text, attachments = []) {
  if (text !== undefined && typeof text !== "string") throw new Error("submit text must be a string");
  if (!Array.isArray(attachments)) throw new Error("attachments must be an array");
  if (!text?.trim() && attachments.length === 0) throw new Error("submit input is empty");
  const input = [{ type: "text", text: text?.trim() ? text : ATTACHMENT_ONLY_PROMPT, text_elements: [] }];
  for (const [index, attachment] of attachments.entries()) {
    if (attachment?.type === "image" && typeof attachment.path === "string") {
      if (!path.isAbsolute(attachment.path)) throw new Error(`attachments[${index}].path must be absolute`);
      input.push({ type: "localImage", path: path.normalize(attachment.path) });
    } else if (attachment?.type === "image" && typeof attachment.url === "string") {
      input.push({ type: "image", url: attachment.url });
    } else if (attachment?.type === "file" && typeof attachment.path === "string") {
      if (!path.isAbsolute(attachment.path)) throw new Error(`attachments[${index}].path must be absolute`);
      const normalized = path.normalize(attachment.path);
      input.push({ type: "mention", name: attachment.name || path.basename(normalized), path: normalized });
    } else {
      throw new Error(`attachments[${index}] must be an image or file reference`);
    }
  }
  return input;
}

function toolLabel(item) {
  const labels = {
    commandExecution: "command",
    fileChange: "file change",
    mcpToolCall: "app tool",
    dynamicToolCall: "tool",
    collabAgentToolCall: "agent task",
    webSearch: "web search",
    imageView: "image view",
    sleep: "wait",
    imageGeneration: "image generation",
  };
  return labels[item?.type] ?? null;
}

function submittedContent(content) {
  return (content ?? []).map((part) => {
    if (part?.type === "text") return { type: "text", text: part.text };
    if (part?.type === "image" || part?.type === "localImage") return { type: "image" };
    if (part?.type === "mention") return { type: "file", name: part.name ?? null };
    return { type: part?.type ?? "attachment" };
  });
}

export class CodexAppServerAdapter extends EventEmitter {
  constructor(options = {}) {
    super();
    this.endpoint = options.endpoint;
    this.url = websocketUrl(options.endpoint);
    this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.clientInfo = options.clientInfo ?? {
      name: "stranger_agents_gateway",
      title: "Stranger Agents Gateway",
      version: "0.1.0",
    };
    this.socket = null;
    this.connecting = null;
    this.initialized = false;
    this.nextRequestId = 1;
    this.pending = new Map();
    this.attached = new Map();
    this.itemPhases = new Map();
  }

  capabilities() {
    return CODEX_APP_SERVER_CAPABILITIES;
  }

  async connect() {
    if (this.connecting) return this.connecting;
    if (this.initialized && this.socket?.readyState === OPEN) return;
    this.connecting = this.openConnection();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  async openConnection() {
    const socket = new this.WebSocketImpl(this.url, {
      perMessageDeflate: false,
      headers: { "User-Agent": `${this.clientInfo.name}/${this.clientInfo.version}` },
    });
    this.socket = socket;
    socket.on("message", (data) => {
      if (this.socket === socket) this.handleMessage(data);
    });
    socket.on("close", () => this.handleClose(new Error("Codex app-server disconnected"), socket));
    socket.on("error", (error) => this.emit("transport_error", error));
    try {
      await new Promise((resolve, reject) => {
        const finish = (error) => {
          clearTimeout(timer);
          socket.off("open", onOpen);
          socket.off("error", onError);
          socket.off("close", onClose);
          if (error) reject(error);
          else resolve();
        };
        const onOpen = () => finish();
        const onError = (error) => finish(error);
        const onClose = () => finish(new Error("Codex app-server closed before initialization"));
        const timer = setTimeout(() => finish(new Error("Codex app-server connection timed out")), this.requestTimeoutMs);
        socket.once("open", onOpen);
        socket.once("error", onError);
        socket.once("close", onClose);
      });
      if (this.socket !== socket) throw new Error("Codex connection was replaced");
      await this.request("initialize", {
        clientInfo: this.clientInfo,
        capabilities: { experimentalApi: true },
      });
      if (this.socket !== socket) throw new Error("Codex connection was replaced");
      this.send({ method: "initialized", params: {} });
      this.initialized = true;
    } catch (error) {
      this.handleClose(error, socket);
      if (typeof socket.terminate === "function") socket.terminate();
      else socket.close();
      throw error;
    }
  }

  send(message) {
    if (this.socket?.readyState !== OPEN) throw new Error("Codex app-server is not connected");
    this.socket.send(JSON.stringify(message));
  }

  request(method, params, { timeoutMs = this.requestTimeoutMs } = {}) {
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.send({ method, id, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async discover({ allowedSessionIds, cwd } = {}) {
    const allowed = requireAllowedIds(allowedSessionIds);
    const [loaded, listed] = await Promise.all([
      this.request("thread/loaded/list", {}),
      this.request("thread/list", { limit: 200, ...(cwd ? { cwd } : {}), useStateDbOnly: true }),
    ]);
    const live = new Set(loaded.data ?? []);
    return (listed.data ?? []).filter((thread) => allowed.has(thread.id) && live.has(thread.id));
  }

  async requireLiveThread(threadId, allowedSessionIds) {
    if (!requireAllowedIds(allowedSessionIds).has(threadId)) {
      throw new Error("Codex thread is not allowed by the live Herdr registry");
    }
    const loaded = await this.request("thread/loaded/list", {});
    if (!(loaded.data ?? []).includes(threadId)) {
      throw new Error("Codex thread is not currently loaded");
    }
  }

  async attach(threadId, { allowedSessionIds } = {}) {
    await this.requireLiveThread(threadId, allowedSessionIds);
    const result = await this.request("thread/resume", { threadId, excludeTurns: true });
    if (result.thread?.id !== threadId || result.thread?.canAcceptDirectInput !== true) {
      throw new Error("Codex thread did not rejoin as a direct-input session");
    }
    this.attached.set(threadId, result.thread.sessionId);
    return result;
  }

  async snapshot(threadId) {
    await this.verifyAttached(threadId);
    const result = await this.request("thread/read", { threadId, includeTurns: false });
    if (result.thread?.sessionId !== this.attached.get(threadId)) {
      throw new Error("Codex session identity changed");
    }
    return result.thread;
  }

  async submit(threadId, options = {}) {
    if (!options.expectedSessionId) throw new Error("expectedSessionId is required for submit");
    await this.verifyAttached(threadId, options.expectedSessionId);
    const input = inputItems(options.text, options.attachments);
    const mode = options.mode ?? "start";
    if (mode === "steer") {
      if (!options.expectedTurnId) throw new Error("expectedTurnId is required for steer");
      return this.request("turn/steer", {
        threadId,
        expectedTurnId: options.expectedTurnId,
        clientUserMessageId: options.clientUserMessageId ?? null,
        input,
      });
    }
    if (mode === "queue") {
      if (!options.clientUserMessageId) throw new Error("clientUserMessageId is required for queue");
      return this.request("thread/queue/add", {
        threadId,
        clientUserMessageId: options.clientUserMessageId,
        input,
      });
    }
    if (mode !== "start") throw new Error(`unsupported Codex submit mode: ${mode}`);
    return this.request("turn/start", {
      threadId,
      clientUserMessageId: options.clientUserMessageId ?? randomUUID(),
      input,
    });
  }

  async interrupt(threadId, { turnId, expectedSessionId } = {}) {
    if (!expectedSessionId) throw new Error("expectedSessionId is required for interrupt");
    await this.verifyAttached(threadId, expectedSessionId);
    if (!turnId) throw new Error("turnId is required for interrupt");
    return this.request("turn/interrupt", { threadId, turnId });
  }

  subscribe(threadId, listener) {
    this.requireAttached(threadId);
    const handler = (event) => {
      if (event.threadId === threadId) listener(event);
    };
    this.on("event", handler);
    return () => this.off("event", handler);
  }

  requireAttached(threadId) {
    if (!this.attached.has(threadId)) throw new Error("Codex thread is not attached");
  }

  async verifyAttached(threadId, expectedSessionId) {
    this.requireAttached(threadId);
    const sessionId = this.attached.get(threadId);
    if (expectedSessionId && expectedSessionId !== sessionId) {
      throw new Error("Codex session identity precondition failed");
    }
    const [loaded, read] = await Promise.all([
      this.request("thread/loaded/list", {}),
      this.request("thread/read", { threadId, includeTurns: false }),
    ]);
    if (!(loaded.data ?? []).includes(threadId) || read.thread?.sessionId !== sessionId) {
      this.attached.delete(threadId);
      throw new Error("Codex live thread identity is stale");
    }
    return read.thread;
  }

  handleMessage(data) {
    let message;
    try {
      message = JSON.parse(data.toString());
      if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("invalid frame");
      if (message.params !== undefined && (!message.params || typeof message.params !== "object" || Array.isArray(message.params))) {
        throw new Error("invalid params");
      }
    } catch {
      this.emit("transport_error", new Error("Codex app-server sent invalid JSON"));
      return;
    }
    if (Object.hasOwn(message, "id") && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message ?? `Codex request failed: ${pending.method}`));
      else pending.resolve(message.result);
      return;
    }
    const event = this.normalize(message);
    if (event) this.emit("event", event);
  }

  normalize(message) {
    const { method, params = {}, emittedAtMs = null } = message;
    if (
      method === "thread/closed" ||
      method === "thread/archived" ||
      method === "thread/deleted" ||
      (method === "thread/status/changed" && params.status?.type === "notLoaded")
    ) {
      this.attached.delete(params.threadId);
    }
    if (method === "thread/status/changed") {
      return { type: "status", threadId: params.threadId, status: params.status?.type ?? "unknown", emittedAtMs };
    }
    if (method === "turn/started") {
      return { type: "turn_start", threadId: params.threadId, turnId: params.turn?.id, emittedAtMs };
    }
    if (method === "turn/completed") {
      return { type: "turn_end", threadId: params.threadId, turnId: params.turn?.id, status: params.turn?.status, emittedAtMs };
    }
    if (method === "error") {
      return { type: "error", threadId: params.threadId, turnId: params.turnId, message: params.error?.message ?? "Codex turn failed", willRetry: params.willRetry === true, emittedAtMs };
    }
    if (method === "item/started") {
      const { item } = params;
      if (item?.type === "agentMessage") {
        this.itemPhases.set(item.id, item.phase);
        return null;
      }
      if (item?.type === "userMessage") {
        return { type: "submitted_input", threadId: params.threadId, turnId: params.turnId, eventId: item.id, content: submittedContent(item.content), emittedAtMs };
      }
      const label = toolLabel(item);
      return label ? { type: "tool_start", threadId: params.threadId, turnId: params.turnId, eventId: item.id, label, emittedAtMs } : null;
    }
    if (method === "item/agentMessage/delta") {
      const phase = this.itemPhases.get(params.itemId);
      if (phase !== "commentary" && phase !== "final_answer") return null;
      return { type: phase === "commentary" ? "commentary_delta" : "final_delta", threadId: params.threadId, turnId: params.turnId, eventId: params.itemId, text: params.delta, emittedAtMs };
    }
    if (method === "item/completed" && params.item?.type === "agentMessage") {
      this.itemPhases.delete(params.item.id);
      const phase = params.item.phase ?? "final_answer";
      if (phase !== "commentary" && phase !== "final_answer") return null;
      return { type: phase === "commentary" ? "commentary" : "final", threadId: params.threadId, turnId: params.turnId, eventId: params.item.id, text: params.item.text, emittedAtMs };
    }
    return null;
  }

  handleClose(error, socket = this.socket) {
    if (socket && this.socket !== socket) return;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.attached.clear();
    this.itemPhases.clear();
    this.socket = null;
    this.initialized = false;
    this.emit("disconnect", error);
  }

  async close() {
    if (!this.socket) return;
    const socket = this.socket;
    await new Promise((resolve) => {
      socket.once("close", resolve);
      socket.close();
      setTimeout(resolve, 500);
    });
    if (this.socket === socket) this.handleClose(new Error("Codex adapter closed"), socket);
  }
}

export { inputItems as codexInputItems, websocketUrl as codexWebSocketUrl };
