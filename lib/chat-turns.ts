// In-process registry of in-flight chat turns, so a response outlives the HTTP
// request that started it.
//
// A dropped connection (flaky wifi, sleeping laptop, closed tab) used to abort
// the model call via request.signal and lose the turn. Now the chat route runs
// the UI message stream into a Turn that buffers every chunk; the original
// response and any later reconnect (GET /api/chat/[threadId]/stream) are just
// subscribers that replay the buffer and then tail it. Only an explicit stop
// (POST /api/chat/stop) aborts generation.
//
// Single long-lived Node process (see lib/chat-steer.ts), so module state is
// shared across requests. Pinned to globalThis so dev-mode HMR doesn't orphan
// running turns.

import type { UIMessageChunk } from "ai";

/** Keepalive cadence, so clients can tell a quiet tool step from a dead socket. */
const HEARTBEAT_MS = 15_000;

/** Transient (never stored on the message) data part the client watchdog listens for. */
export const HEARTBEAT_PART_TYPE = "data-heartbeat";

/** How long a finished turn keeps guarding its message against stale client writes. */
const FINISHED_TURN_TTL_MS = 5 * 60_000;

function envMs(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** A turn whose stream yields nothing for this long is presumed hung and aborted. */
const TURN_IDLE_TIMEOUT_MS = envMs("CHAT_TURN_IDLE_TIMEOUT_MS", 10 * 60_000);

/** Hard ceiling on a single turn's runtime. */
const TURN_MAX_DURATION_MS = envMs("CHAT_TURN_MAX_DURATION_MS", 60 * 60_000);

/** Grace for an aborted stream to wind down before the turn stops reading it. */
const ABORT_GRACE_MS = 30_000;

/** How long a stop that arrived before its turn registered stays pending. */
const PENDING_STOP_TTL_MS = 2 * 60_000;

type Listener = (chunk: UIMessageChunk | null) => void;

export type ChatTurn = {
  threadId: string;
  userId: number;
  userMessageId: string | null;
  startedAt: number;
  /** When the reply last showed something new (text, reasoning, or a tool call); 0 before that. */
  activityAt: number;
  messageId: string | null;
  chunks: UIMessageChunk[];
  done: boolean;
  stopped: boolean;
  listeners: Set<Listener>;
  abort: AbortController;
};

const globalTurns = globalThis as typeof globalThis & { __agentsChatTurns?: Map<string, ChatTurn> };
const turns = (globalTurns.__agentsChatTurns ??= new Map<string, ChatTurn>());

// Notified when a thread's turn starts or finishes (the inbox's "working" state).
const globalWatchers = globalThis as typeof globalThis & { __agentsChatTurnWatchers?: Set<(threadId: string) => void> };
const turnWatchers = (globalWatchers.__agentsChatTurnWatchers ??= new Set<(threadId: string) => void>());

export function watchTurns(fn: (threadId: string) => void): () => void {
  turnWatchers.add(fn);
  return () => { turnWatchers.delete(fn); };
}

// Chunks that put something new on screen; each one counts as an update for the inbox.
const ACTIVITY_CHUNKS = new Set(["text-start", "reasoning-start", "tool-input-start"]);

function notifyTurnWatchers(threadId: string): void {
  for (const fn of turnWatchers) {
    try { fn(threadId); } catch { /* watchers never break a turn */ }
  }
}

// Stops sent while the request was still being prepared (no turn yet), keyed
// by thread and matched on the user message the turn answers.
const globalStops = globalThis as typeof globalThis & {
  __agentsChatPendingStops?: Map<string, { userMessageId: string; at: number }>;
};
const pendingStops = (globalStops.__agentsChatPendingStops ??= new Map());

/**
 * Register a new turn for a thread, aborting any turn still running there.
 * Starts already stopped if the client cancelled this message before it got here.
 */
export function startTurn(threadId: string, userId: number, userMessageId: string | null = null): ChatTurn {
  const existing = turns.get(threadId);
  if (existing && !existing.done) existing.abort.abort();
  const turn: ChatTurn = {
    threadId,
    userId,
    userMessageId,
    startedAt: Date.now(),
    activityAt: 0,
    messageId: null,
    chunks: [],
    done: false,
    stopped: false,
    listeners: new Set(),
    abort: new AbortController(),
  };
  turns.set(threadId, turn);
  notifyTurnWatchers(threadId);
  const pending = pendingStops.get(threadId);
  if (pending && userMessageId && pending.userMessageId === userMessageId) {
    pendingStops.delete(threadId);
    if (Date.now() - pending.at < PENDING_STOP_TTL_MS) {
      turn.stopped = true;
      turn.abort.abort();
    }
  }
  return turn;
}

/**
 * Drain the turn's UI message stream in the background, independent of any
 * client connection. Resolves when the stream ends.
 */
export async function runTurn(turn: ChatTurn, stream: ReadableStream<UIMessageChunk>): Promise<void> {
  const reader = stream.getReader();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  // Server-side deadline: no client disconnect will ever abort a hung turn.
  const expire = (reason: string) => {
    if (turn.done || turn.abort.signal.aborted) return;
    console.warn(`[chat] turn on thread ${turn.threadId} aborted: ${reason}`);
    const chunk: UIMessageChunk = { type: "error", errorText: `Response stopped: ${reason}.` };
    for (const listener of turn.listeners) listener(chunk);
    turn.stopped = true;
    turn.abort.abort();
    // A tool that ignores the abort signal would hold the stream open forever.
    graceTimer = setTimeout(() => { void reader.cancel().catch(() => {}); }, ABORT_GRACE_MS);
    graceTimer.unref?.();
  };
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => expire("no progress for too long"), TURN_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };
  const maxTimer = setTimeout(() => expire("took too long"), TURN_MAX_DURATION_MS);
  maxTimer.unref?.();
  armIdle();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armIdle();
      if (value.type === "start" && value.messageId) turn.messageId = value.messageId;
      turn.chunks.push(value);
      for (const listener of turn.listeners) listener(value);
      if (ACTIVITY_CHUNKS.has(value.type)) {
        turn.activityAt = Date.now();
        notifyTurnWatchers(turn.threadId);
      }
    }
  } catch (err) {
    const chunk: UIMessageChunk = { type: "error", errorText: err instanceof Error ? err.message : "Stream failed" };
    turn.chunks.push(chunk);
    for (const listener of turn.listeners) listener(chunk);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (graceTimer) clearTimeout(graceTimer);
    clearTimeout(maxTimer);
    // Finished turns are persisted and reconnects reload from the DB, so drop
    // the buffer; the entry lingers only for isServerOwnedMessage().
    turn.done = true;
    turn.chunks = [];
    for (const listener of turn.listeners) listener(null);
    turn.listeners.clear();
    notifyTurnWatchers(turn.threadId);
    setTimeout(() => {
      if (turns.get(turn.threadId) === turn) turns.delete(turn.threadId);
    }, FINISHED_TURN_TTL_MS).unref?.();
  }
}

/**
 * A fresh stream for one client: replays everything buffered so far, then
 * tails live chunks. Cancelling it (client disconnect) detaches the listener
 * without touching the turn.
 */
export function subscribeTurn(turn: ChatTurn): ReadableStream<UIMessageChunk> {
  let listener: Listener | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const detach = () => {
    if (listener) turn.listeners.delete(listener);
    if (heartbeat) clearInterval(heartbeat);
  };
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of turn.chunks) controller.enqueue(chunk);
      if (turn.done) {
        controller.close();
        return;
      }
      listener = (chunk) => {
        try {
          if (chunk) controller.enqueue(chunk);
          else {
            detach();
            controller.close();
          }
        } catch {
          // Controller already closed by a cancel — nothing to deliver to.
          detach();
        }
      };
      turn.listeners.add(listener);
      heartbeat = setInterval(() => {
        try {
          controller.enqueue({ type: HEARTBEAT_PART_TYPE, data: {}, transient: true });
        } catch {
          detach();
        }
      }, HEARTBEAT_MS);
    },
    cancel() {
      detach();
    },
  });
}

export function getTurn(threadId: string): ChatTurn | null {
  return turns.get(threadId) ?? null;
}

/**
 * Abort a running turn on explicit user stop. With userMessageId, a stop that
 * beats its turn here (still being prepared) is held and applied by startTurn.
 * Returns false if there was nothing to stop or hold.
 */
export function stopTurn(threadId: string, userMessageId?: string): boolean {
  const turn = turns.get(threadId);
  const running = !!turn && !turn.done;
  if (running) {
    turn.stopped = true;
    turn.abort.abort();
  }
  if (!userMessageId || turn?.userMessageId === userMessageId) return running;
  const now = Date.now();
  for (const [id, stop] of pendingStops) {
    if (now - stop.at >= PENDING_STOP_TTL_MS) pendingStops.delete(id);
  }
  pendingStops.set(threadId, { userMessageId, at: now });
  return true;
}

/**
 * True when the server is the one persisting this assistant message, so a
 * client's stale partial copy (written after a disconnect) must not overwrite
 * it. Explicitly stopped turns hand persistence back to the client.
 */
export function isServerOwnedMessage(threadId: string, messageId: string): boolean {
  const turn = turns.get(threadId);
  return !!turn && !turn.stopped && turn.messageId === messageId;
}
