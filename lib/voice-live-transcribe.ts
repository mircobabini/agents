/**
 * Live streaming speech-to-text adapter plugging into Voice Milestone 1's ordered
 * `VoiceDraftState` slots.
 *
 * Exposes a vendor-agnostic `StreamingSttAdapter` interface so alternative streaming
 * STT providers can swap in without UI changes, with `OpenAiRealtimeSttAdapter`
 * implemented over the shared `lib/webrtc-realtime.ts` transport and backed by M1's
 * free local WAV safety net (/api/transcribe).
 */

import {
  connectRealtimeWebRtc,
  type ConnectRealtimeWebRtcOptions,
  type RealtimeWebRtcClient,
  type RealtimeWebRtcState,
} from "./webrtc-realtime";

export const DEFAULT_STREAMING_COMMIT_TIMEOUT_MS = 3_000;
export const DEFAULT_IDLE_HANGUP_MS = 60_000;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
export const DEFAULT_RETRY_BACKOFF_BASE_MS = 1_500;

export type StreamingSttStatus = "idle" | "connecting" | "connected" | "fallback";

export type StreamingSttCommitInput = {
  slotId: number;
  /** Local WAV blob built in parallel by M1's VoicePcmCapture as a free safety net. */
  fallbackWav: Blob | null;
  /** Exact number of samples emitted through the gated delay line before commit (0 skips empty commit). */
  emittedSamples: number;
};

export type StreamingSttCommitResult = {
  slotId: number;
  text: string;
  source: "streaming" | "batch_fallback";
  usage?: Record<string, unknown>;
};

export type StreamingSttItemInterim = {
  itemId: string;
  /** Mapped commit slotId if already committed, or null while still streaming uncommitted audio. */
  slotId: number | null;
  text: string;
};

export type StreamingSttCallbacks = {
  /** Called as live streaming interim text arrives while speaking (or clears on commit/reset). */
  onInterimText: (text: string) => void;
  /** Optional item-scoped interim callback so callers can route late deltas to their exact slot after rollover. */
  onItemInterimText?: (info: StreamingSttItemInterim) => void;
  /** Called when transport status changes (idle / connecting / connected / fallback). */
  onStatusChange?: (status: StreamingSttStatus) => void;
  /** Optional hook receiving OpenAI transcription usage payloads for verification/telemetry. */
  onUsage?: (usage: Record<string, unknown>) => void;
};

export interface StreamingSttAdapter {
  /** Ensure the realtime connection is live (lazy connect / reconnect after idle hangup). */
  ensureConnected: (threadId?: string | null) => Promise<boolean>;
  /** Open the outbound audio gate via RTCRtpSender.replaceTrack(track). */
  openAudioGate: (track: MediaStreamTrack | null) => Promise<boolean>;
  /** Close the outbound audio gate via RTCRtpSender.replaceTrack(null) and start idle hangup timer. */
  closeAudioGate: () => Promise<void>;
  /**
   * Commit the audio just drained for `slotId`.
   * Resolves via realtime `.completed` or seamless WAV fallback; rejects only if both fail.
   */
  commitSlot: (input: StreamingSttCommitInput) => Promise<StreamingSttCommitResult>;
  /** Clear uncommitted OpenAI input audio buffer without disturbing already-pending committed slots. */
  discardUncommitted: () => void;
  /** Clear pending turn maps, interim text, and timers on explicit cancelDraft / stop / pausedAway. */
  resetTurn: (opts?: { clearBuffer?: boolean }) => void;
  /** Immediately close WebRTC peer connection and best-effort hang up server call. */
  disconnect: () => Promise<void>;
  getStatus: () => StreamingSttStatus;
  isConnected: () => boolean;
}

export type OpenAiRealtimeSttAdapterOptions = {
  callbacks: StreamingSttCallbacks;
  /** Transcribe a local WAV blob via M1's /api/transcribe safety net. */
  transcribeFallbackWav: (wav: Blob, signal: AbortSignal) => Promise<string>;
  /** Timeout waiting for `.completed` after commit before falling back to WAV (ms). Default 3000. */
  commitTimeoutMs?: number;
  /** Gated-closed idle duration before auto-hanging up WebRTC call (ms). Default 60000. */
  idleHangupMs?: number;
  /** Consecutive transient connect/drop failures before locking to batch fallback for the session. Default 3. */
  maxConsecutiveFailures?: number;
  /** Base exponential backoff delay (ms) after a transient disconnect or connect failure. Default 1500. */
  retryBackoffBaseMs?: number;
  /** Optional clock for testing retry backoff deterministically. */
  now?: () => number;
  /** Optional custom fetch implementation (for tests). */
  fetchImpl?: typeof fetch;
  /** Optional custom WebRTC connector (for tests). */
  connectWebRtc?: (opts: ConnectRealtimeWebRtcOptions) => Promise<RealtimeWebRtcClient>;
};

type PendingCommit = {
  slotId: number;
  turnGen: number;
  fallbackWav: Blob | null;
  itemId: string | null;
  settled: boolean;
  /** True when an unmatched commit timed out before `input_audio_buffer.committed` arrived; preserves FIFO alignment. */
  tombstoned: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  fallbackController: AbortController | null;
  resolve: (res: StreamingSttCommitResult) => void;
  reject: (err: Error) => void;
};

type EarlyCompletedEntry = {
  transcript: string;
  usage?: Record<string, unknown>;
};

/** OpenAI Realtime transcription adapter over the mode-agnostic WebRTC transport. */
export class OpenAiRealtimeSttAdapter implements StreamingSttAdapter {
  private readonly callbacks: StreamingSttCallbacks;
  private readonly transcribeFallbackWav: (wav: Blob, signal: AbortSignal) => Promise<string>;
  private readonly commitTimeoutMs: number;
  private readonly idleHangupMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly retryBackoffBaseMs: number;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly connectWebRtc: (opts: ConnectRealtimeWebRtcOptions) => Promise<RealtimeWebRtcClient>;

  private client: RealtimeWebRtcClient | null = null;
  private activeCallId: string | null = null;
  private status: StreamingSttStatus = "idle";
  private connectPromise: Promise<boolean> | null = null;
  private connectAbort: AbortController | null = null;
  private gateOpen = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private turnGen = 0;
  private consecutiveFailures = 0;
  private nextRetryAt = 0;

  // Ordered commit mapping + early-event buffers for out-of-order OpenAI events.
  private readonly unmappedCommits: PendingCommit[] = [];
  private readonly itemToCommit = new Map<string, PendingCommit>();
  private readonly tombstonedItemIds = new Set<string>();
  private readonly activeFallbackControllers = new Set<AbortController>();
  private readonly deltasByItemId = new Map<string, string>();
  private readonly earlyCompleted = new Map<string, EarlyCompletedEntry>();
  private readonly earlyFailed = new Map<string, string>();
  private lastInterimEmitted = "";

  constructor(opts: OpenAiRealtimeSttAdapterOptions) {
    this.callbacks = opts.callbacks;
    this.transcribeFallbackWav = opts.transcribeFallbackWav;
    this.commitTimeoutMs = Math.max(50, opts.commitTimeoutMs ?? DEFAULT_STREAMING_COMMIT_TIMEOUT_MS);
    this.idleHangupMs = Math.max(50, opts.idleHangupMs ?? DEFAULT_IDLE_HANGUP_MS);
    this.maxConsecutiveFailures = Math.max(1, opts.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES);
    this.retryBackoffBaseMs = Math.max(0, opts.retryBackoffBaseMs ?? DEFAULT_RETRY_BACKOFF_BASE_MS);
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetchImpl ?? ((...args) => fetch(...args));
    this.connectWebRtc = opts.connectWebRtc ?? connectRealtimeWebRtc;
  }

  getStatus(): StreamingSttStatus {
    return this.status;
  }

  isConnected(): boolean {
    return this.client !== null && this.client.getState() === "connected";
  }

  private setStatus(next: StreamingSttStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.callbacks.onStatusChange?.(next);
  }

  private emitInterim(text: string): void {
    const clean = text.trim();
    if (clean === this.lastInterimEmitted) return;
    this.lastInterimEmitted = clean;
    this.callbacks.onInterimText(clean);
  }

  private recomputeInterimText(): void {
    // Show deltas from the latest non-settled item (typically the active speaking utterance).
    let latest = "";
    for (const deltaText of this.deltasByItemId.values()) {
      if (deltaText.trim()) latest = deltaText;
    }
    this.emitInterim(latest);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleHangup(): void {
    this.clearIdleTimer();
    if (!this.client || this.gateOpen) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.gateOpen || !this.client) return;
      // Wait for any non-tombstoned in-flight commits to finish before hanging up.
      const hasLivePending =
        this.itemToCommit.size > 0 || this.unmappedCommits.some((c) => !c.tombstoned);
      if (hasLivePending) {
        this.scheduleIdleHangup();
        return;
      }
      void this.hangupInternal({ nextStatus: "idle" });
    }, this.idleHangupMs);
  }

  private async deleteServerCall(callId: string | null): Promise<void> {
    if (!callId) return;
    try {
      await this.fetchImpl("/api/voice/realtime/session", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callId }),
        keepalive: true,
      });
    } catch {
      // Best-effort cleanup only; server 15-min timeout guarantees eventual termination.
    }
  }

  private async hangupInternal(opts: { nextStatus: StreamingSttStatus }): Promise<void> {
    this.clearIdleTimer();
    this.gateOpen = false;
    this.connectAbort?.abort();
    this.connectAbort = null;
    this.connectPromise = null;

    const client = this.client;
    const callId = this.activeCallId;
    this.client = null;
    this.activeCallId = null;

    if (client) {
      try { client.close(); } catch { /* noop */ }
    }
    this.setStatus(opts.nextStatus);
    await this.deleteServerCall(callId);
  }

  private recordTransientFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
      this.nextRetryAt = Number.POSITIVE_INFINITY;
      this.setStatus("fallback");
      return;
    }
    const backoff = this.retryBackoffBaseMs * (2 ** (this.consecutiveFailures - 1));
    this.nextRetryAt = this.now() + backoff;
    this.setStatus("idle");
  }

  async ensureConnected(threadId?: string | null): Promise<boolean> {
    if (this.isConnected()) return true;
    if (this.status === "fallback") return false;
    if (this.now() < this.nextRetryAt) return false;
    if (this.connectPromise) return this.connectPromise;

    const trimmedThreadId = typeof threadId === "string" ? threadId.trim() : "";
    this.setStatus("connecting");
    const abort = new AbortController();
    this.connectAbort = abort;

    const run = (async (): Promise<boolean> => {
      let exchangedCallId: string | null = null;
      let permanentConfigFailure = false;
      try {
        const client = await this.connectWebRtc({
          track: null,
          audioDirection: "sendonly",
          signal: abort.signal,
          sdpExchange: async (offerSdp, signal) => {
            const res = await this.fetchImpl("/api/voice/realtime/session", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ...(trimmedThreadId ? { threadId: trimmedThreadId } : {}),
                mode: "transcription",
                sdp: offerSdp,
              }),
              signal,
            });
            if (!res.ok) {
              if (res.status === 404 || res.status === 503) {
                permanentConfigFailure = true;
              }
              throw new Error(`Realtime session unavailable (HTTP ${res.status})`);
            }
            const data = (await res.json()) as {
              sdp?: string;
              callId?: string;
              maxDurationMs?: number;
            };
            if (data?.callId) {
              exchangedCallId = data.callId;
            }
            if (!data?.sdp) {
              throw new Error("Realtime session returned no SDP answer.");
            }
            return {
              sdp: data.sdp,
              callId: data.callId,
              maxDurationMs: data.maxDurationMs,
            };
          },
          onEvent: (event) => this.handleRealtimeEvent(event),
          onStateChange: (nextState) => this.handleTransportStateChange(nextState),
        });

        if (abort.signal.aborted) {
          client.close();
          await this.deleteServerCall(client.callId ?? exchangedCallId);
          return false;
        }

        this.client = client;
        this.activeCallId = client.callId ?? exchangedCallId;
        this.consecutiveFailures = 0;
        this.nextRetryAt = 0;
        this.setStatus("connected");
        // Connected while gated closed -> start idle hangup countdown immediately.
        if (!this.gateOpen) {
          this.scheduleIdleHangup();
        }
        return true;
      } catch {
        // Clean up any server-side call minted before ICE/DC failed or timed out (Minor #6).
        if (exchangedCallId) {
          void this.deleteServerCall(exchangedCallId);
        }
        if (abort.signal.aborted) return false;
        this.client = null;
        this.activeCallId = null;
        if (permanentConfigFailure) {
          this.setStatus("fallback");
        } else {
          this.recordTransientFailure();
        }
        return false;
      } finally {
        if (this.connectAbort === abort) {
          this.connectAbort = null;
          this.connectPromise = null;
        }
      }
    })();

    this.connectPromise = run;
    return run;
  }

  async openAudioGate(track: MediaStreamTrack | null): Promise<boolean> {
    if (!track || !this.isConnected() || !this.client) return false;
    this.clearIdleTimer();
    this.gateOpen = true;
    try {
      await this.client.setTrack(track);
      return true;
    } catch {
      this.gateOpen = false;
      return false;
    }
  }

  async closeAudioGate(): Promise<void> {
    this.gateOpen = false;
    if (this.client && this.client.getState() === "connected") {
      try {
        await this.client.setTrack(null);
      } catch {
        // Ignore replaceTrack errors on closing peer connections.
      }
      this.scheduleIdleHangup();
    }
  }

  private handleTransportStateChange(nextState: RealtimeWebRtcState): void {
    if (nextState === "disconnected" || nextState === "failed" || nextState === "closed") {
      if (!this.client) return; // Already torn down intentionally.
      const droppedClient = this.client;
      const droppedCallId = this.activeCallId;
      this.client = null;
      this.activeCallId = null;
      this.gateOpen = false;
      this.clearIdleTimer();
      try { droppedClient.close(); } catch { /* noop */ }
      void this.deleteServerCall(droppedCallId);

      // Retry with backoff after involuntary drops; lock to batch only after maxConsecutiveFailures (Minor #1).
      this.recordTransientFailure();
      this.failOverAllPendingCommits("Realtime connection dropped.");
    }
  }

  private handleRealtimeEvent(event: Record<string, unknown>): void {
    const type = typeof event.type === "string" ? event.type : "";
    if (!type) return;

    if (type === "conversation.item.input_audio_transcription.delta") {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (!itemId || !delta || this.tombstonedItemIds.has(itemId)) return;
      const prev = this.deltasByItemId.get(itemId) ?? "";
      const nextText = prev + delta;
      this.deltasByItemId.set(itemId, nextText);
      const mappedSlotId = this.itemToCommit.get(itemId)?.slotId ?? null;
      this.callbacks.onItemInterimText?.({ itemId, slotId: mappedSlotId, text: nextText.trim() });
      this.recomputeInterimText();
      return;
    }

    if (type === "input_audio_buffer.committed") {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      if (!itemId) return;
      const pending = this.unmappedCommits.shift();
      if (!pending) return;

      // Consume timed-out placeholder cleanly so late committed never shifts into slot N+1 (M2).
      if (pending.tombstoned || pending.settled) {
        this.tombstonedItemIds.add(itemId);
        this.earlyCompleted.delete(itemId);
        this.earlyFailed.delete(itemId);
        this.deltasByItemId.delete(itemId);
        this.recomputeInterimText();
        return;
      }

      pending.itemId = itemId;
      this.itemToCommit.set(itemId, pending);

      // Reconcile if `.completed` or `.failed` arrived before `.committed`.
      const earlyDone = this.earlyCompleted.get(itemId);
      if (earlyDone) {
        this.earlyCompleted.delete(itemId);
        this.finalizeCommitStreaming(pending, earlyDone.transcript, earlyDone.usage);
        return;
      }
      const earlyErr = this.earlyFailed.get(itemId);
      if (earlyErr !== undefined) {
        this.earlyFailed.delete(itemId);
        this.triggerWavFallback(pending, earlyErr);
      }
      return;
    }

    if (type === "conversation.item.input_audio_transcription.completed") {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const transcript = typeof event.transcript === "string" ? event.transcript : "";
      const usage =
        event.usage && typeof event.usage === "object" && !Array.isArray(event.usage)
          ? (event.usage as Record<string, unknown>)
          : undefined;
      if (usage) {
        this.callbacks.onUsage?.(usage);
      }
      if (!itemId) return;

      this.deltasByItemId.delete(itemId);
      this.recomputeInterimText();

      if (this.tombstonedItemIds.has(itemId)) {
        this.tombstonedItemIds.delete(itemId);
        this.earlyCompleted.delete(itemId);
        this.earlyFailed.delete(itemId);
        return;
      }

      const pending = this.itemToCommit.get(itemId);
      if (pending) {
        this.finalizeCommitStreaming(pending, transcript, usage);
      } else {
        this.earlyCompleted.set(itemId, { transcript, usage });
      }
      return;
    }

    if (type === "conversation.item.input_audio_transcription.failed") {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const errMsg =
        event.error && typeof event.error === "object" && typeof (event.error as { message?: unknown }).message === "string"
          ? ((event.error as { message: string }).message)
          : "Streaming transcription failed.";
      if (!itemId) return;

      this.deltasByItemId.delete(itemId);
      this.recomputeInterimText();

      if (this.tombstonedItemIds.has(itemId)) {
        this.tombstonedItemIds.delete(itemId);
        this.earlyCompleted.delete(itemId);
        this.earlyFailed.delete(itemId);
        return;
      }

      const pending = this.itemToCommit.get(itemId);
      if (pending) {
        this.triggerWavFallback(pending, errMsg);
      } else {
        this.earlyFailed.set(itemId, errMsg);
      }
      return;
    }

    if (type === "error") {
      const errObj =
        event.error && typeof event.error === "object"
          ? (event.error as { code?: unknown; message?: unknown })
          : null;
      const code = typeof errObj?.code === "string" ? errObj.code : "";
      const msg = typeof errObj?.message === "string" ? errObj.message : "Realtime transcription error.";
      // Empty-buffer error means OpenAI rejected commit and will NOT emit input_audio_buffer.committed.
      if (code.includes("empty") && this.unmappedCommits.length > 0) {
        const oldest = this.unmappedCommits.shift()!;
        if (!oldest.tombstoned && !oldest.settled) {
          this.triggerWavFallback(oldest, msg, { keepTombstone: false });
        }
      }
    }
  }

  private detachPending(pending: PendingCommit, keepTombstone = false): void {
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    const idx = this.unmappedCommits.indexOf(pending);
    if (idx !== -1) {
      if (keepTombstone) {
        // Leave tombstoned placeholder in FIFO queue so a late committed event consumes it instead of slot N+1.
        pending.tombstoned = true;
      } else {
        this.unmappedCommits.splice(idx, 1);
      }
    }
    if (pending.itemId) {
      if (this.itemToCommit.get(pending.itemId) === pending) {
        this.itemToCommit.delete(pending.itemId);
      }
      this.deltasByItemId.delete(pending.itemId);
    }
    this.recomputeInterimText();
  }

  private finalizeCommitStreaming(
    pending: PendingCommit,
    transcript: string,
    usage?: Record<string, unknown>,
  ): void {
    if (pending.settled) return;
    pending.settled = true;
    this.detachPending(pending, false);
    pending.resolve({
      slotId: pending.slotId,
      text: transcript.trim(),
      source: "streaming",
      ...(usage ? { usage } : {}),
    });
  }

  private triggerWavFallback(
    pending: PendingCommit,
    reason: string,
    opts: { keepTombstone?: boolean } = {},
  ): void {
    if (pending.settled) return;
    pending.settled = true;
    this.detachPending(pending, Boolean(opts.keepTombstone));

    const wav = pending.fallbackWav;
    if (!wav || wav.size === 0) {
      pending.resolve({
        slotId: pending.slotId,
        text: "",
        source: "batch_fallback",
      });
      return;
    }

    const controller = new AbortController();
    pending.fallbackController = controller;
    this.activeFallbackControllers.add(controller);
    const expectedGen = pending.turnGen;

    void this.transcribeFallbackWav(wav, controller.signal).then(
      (text) => {
        pending.fallbackController = null;
        this.activeFallbackControllers.delete(controller);
        if (this.turnGen !== expectedGen || controller.signal.aborted) {
          pending.resolve({ slotId: pending.slotId, text: "", source: "batch_fallback" });
          return;
        }
        pending.resolve({
          slotId: pending.slotId,
          text: text.trim(),
          source: "batch_fallback",
        });
      },
      (err) => {
        pending.fallbackController = null;
        this.activeFallbackControllers.delete(controller);
        if (this.turnGen !== expectedGen || controller.signal.aborted) {
          pending.resolve({ slotId: pending.slotId, text: "", source: "batch_fallback" });
          return;
        }
        pending.reject(
          err instanceof Error ? err : new Error(reason || "Transcription failed."),
        );
      },
    );
  }

  private failOverAllPendingCommits(reason: string): void {
    const all: PendingCommit[] = [
      ...this.unmappedCommits.splice(0),
      ...this.itemToCommit.values(),
    ];
    this.itemToCommit.clear();
    this.tombstonedItemIds.clear();
    this.deltasByItemId.clear();
    this.earlyCompleted.clear();
    this.earlyFailed.clear();
    this.emitInterim("");

    for (const pending of all) {
      if (!pending.tombstoned && !pending.settled) {
        this.triggerWavFallback(pending, reason, { keepTombstone: false });
      }
    }
  }

  commitSlot(input: StreamingSttCommitInput): Promise<StreamingSttCommitResult> {
    const turnGen = this.turnGen;

    // Never send input_audio_buffer.commit on an empty buffer or disconnected channel.
    if (input.emittedSamples <= 0 || !this.isConnected() || !this.client) {
      if (!input.fallbackWav || input.fallbackWav.size === 0) {
        return Promise.resolve({
          slotId: input.slotId,
          text: "",
          source: "batch_fallback",
        });
      }
      return new Promise<StreamingSttCommitResult>((resolve, reject) => {
        const synthetic: PendingCommit = {
          slotId: input.slotId,
          turnGen,
          fallbackWav: input.fallbackWav,
          itemId: null,
          settled: false,
          tombstoned: false,
          timer: null,
          fallbackController: null,
          resolve,
          reject,
        };
        this.triggerWavFallback(synthetic, "Streaming channel not ready.", { keepTombstone: false });
      });
    }

    return new Promise<StreamingSttCommitResult>((resolve, reject) => {
      const pending: PendingCommit = {
        slotId: input.slotId,
        turnGen,
        fallbackWav: input.fallbackWav,
        itemId: null,
        settled: false,
        tombstoned: false,
        timer: null,
        fallbackController: null,
        resolve,
        reject,
      };

      this.unmappedCommits.push(pending);
      pending.timer = setTimeout(() => {
        // Keep FIFO tombstone if committed has not arrived yet so late committed cannot shift into slot N+1.
        this.triggerWavFallback(pending, "Timed out waiting for live transcript.", {
          keepTombstone: pending.itemId === null,
        });
      }, this.commitTimeoutMs);

      const sent = this.client!.send({ type: "input_audio_buffer.commit" });
      if (!sent) {
        this.triggerWavFallback(pending, "Realtime data channel closed before commit.", {
          keepTombstone: false,
        });
      }
    });
  }

  /** Clear uncommitted OpenAI input audio buffer without disturbing already-pending commits or fallbacks. */
  discardUncommitted(): void {
    for (const itemId of [...this.deltasByItemId.keys()]) {
      if (!this.itemToCommit.has(itemId)) {
        this.deltasByItemId.delete(itemId);
      }
    }
    this.recomputeInterimText();
    if (this.client && this.client.getState() === "connected") {
      this.client.send({ type: "input_audio_buffer.clear" });
    }
  }

  resetTurn(opts?: { clearBuffer?: boolean }): void {
    this.turnGen += 1;
    const all: PendingCommit[] = [
      ...this.unmappedCommits.splice(0),
      ...this.itemToCommit.values(),
    ];
    this.itemToCommit.clear();
    this.tombstonedItemIds.clear();
    this.deltasByItemId.clear();
    this.earlyCompleted.clear();
    this.earlyFailed.clear();
    this.emitInterim("");

    for (const controller of this.activeFallbackControllers) {
      controller.abort();
    }
    this.activeFallbackControllers.clear();

    for (const pending of all) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      if (pending.fallbackController) {
        pending.fallbackController.abort();
        pending.fallbackController = null;
      }
      if (!pending.settled) {
        pending.settled = true;
        pending.resolve({ slotId: pending.slotId, text: "", source: "batch_fallback" });
      }
    }

    if (opts?.clearBuffer && this.client && this.client.getState() === "connected") {
      this.client.send({ type: "input_audio_buffer.clear" });
    }
  }

  async disconnect(): Promise<void> {
    this.resetTurn({ clearBuffer: false });
    await this.hangupInternal({ nextStatus: "idle" });
  }
}
