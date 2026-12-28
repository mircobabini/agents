// Unit tests for live streaming transcription adapter (lib/voice-live-transcribe.ts):
// live deltas, ordered item_id -> slot mapping (including out-of-order completion),
// WAV safety-net fallback on .failed / 3s timeout / disconnect, empty-buffer commit guard,
// 60s idle hangup, and cancel/stop cleanup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type * as LiveModule from "../lib/voice-live-transcribe";
import type * as WebRtcModule from "../lib/webrtc-realtime";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const live: typeof LiveModule = await import("../lib/voice-live-transcribe" + ".ts");

type HarnessTransport = {
  client: WebRtcModule.RealtimeWebRtcClient;
  sent: Array<Record<string, unknown>>;
  tracks: Array<MediaStreamTrack | null>;
  emitEvent: (ev: Record<string, unknown>) => void;
  emitState: (s: WebRtcModule.RealtimeWebRtcState) => void;
  closedCount: () => number;
};

function createFakeTransportConnector(callId = "rtc_live_1") {
  const transports: HarnessTransport[] = [];
  const connectWebRtc = async (
    opts: WebRtcModule.ConnectRealtimeWebRtcOptions,
  ): Promise<WebRtcModule.RealtimeWebRtcClient> => {
    let state: WebRtcModule.RealtimeWebRtcState = "connected";
    let closed = 0;
    const sent: Array<Record<string, unknown>> = [];
    const tracks: Array<MediaStreamTrack | null> = [];
    const client: WebRtcModule.RealtimeWebRtcClient = {
      send(ev) {
        if (state !== "connected") return false;
        sent.push(ev);
        return true;
      },
      async setTrack(t) {
        tracks.push(t);
      },
      close() {
        closed += 1;
        state = "closed";
      },
      getState() {
        return state;
      },
      callId,
      maxDurationMs: 900_000,
    };
    const h: HarnessTransport = {
      client,
      sent,
      tracks,
      emitEvent: (ev) => opts.onEvent?.(ev),
      emitState: (s) => {
        state = s;
        opts.onStateChange?.(s);
      },
      closedCount: () => closed,
    };
    transports.push(h);
    return client;
  };
  return { connectWebRtc, transports };
}

test("OpenAiRealtimeSttAdapter streams live deltas, maps item_id to slots out-of-order, and tracks usage", async () => {
  const { connectWebRtc, transports } = createFakeTransportConnector("rtc_stream_1");
  const interims: string[] = [];
  const usages: Array<Record<string, unknown>> = [];
  const wavFallbackCalls: Blob[] = [];

  const adapter = new live.OpenAiRealtimeSttAdapter({
    callbacks: {
      onInterimText: (t) => interims.push(t),
      onUsage: (u) => usages.push(u),
    },
    transcribeFallbackWav: async (wav) => {
      wavFallbackCalls.push(wav);
      return "should not run";
    },
    connectWebRtc,
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
  });

  assert.equal(await adapter.ensureConnected("t1"), true);
  const t = transports[0];

  const fakeTrack = { id: "delay-1" } as unknown as MediaStreamTrack;
  assert.equal(await adapter.openAudioGate(fakeTrack), true);
  assert.deepEqual(t.tracks, [fakeTrack]);

  // Live deltas stream while speaking BEFORE commit
  t.emitEvent({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_a", delta: "Checking " });
  t.emitEvent({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_a", delta: "the logs" });
  assert.deepEqual(interims, ["Checking", "Checking the logs"]);

  // Commit slot 1 and slot 2 in order; slot 2 completes BEFORE slot 1 and slot 2's .completed arrives BEFORE its .committed!
  const wav1 = new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" });
  const wav2 = new Blob([new Uint8Array([4, 5, 6])], { type: "audio/wav" });
  const p1 = adapter.commitSlot({ slotId: 1, fallbackWav: wav1, emittedSamples: 16_000 });
  const p2 = adapter.commitSlot({ slotId: 2, fallbackWav: wav2, emittedSamples: 16_000 });

  assert.equal(t.sent.length, 2);
  assert.deepEqual(t.sent[0], { type: "input_audio_buffer.commit" });
  assert.deepEqual(t.sent[1], { type: "input_audio_buffer.commit" });

  // Slot 1 committed first, then slot 2 completes early BEFORE slot 2 committed!
  t.emitEvent({ type: "input_audio_buffer.committed", item_id: "item_a" });
  t.emitEvent({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item_b",
    transcript: "Second clause ready.",
    usage: { type: "duration", seconds: 1.4 },
  });
  t.emitEvent({ type: "input_audio_buffer.committed", item_id: "item_b" });
  t.emitEvent({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item_a",
    transcript: "Checking the logs.",
    usage: { type: "duration", seconds: 1.1 },
  });

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, {
    slotId: 1,
    text: "Checking the logs.",
    source: "streaming",
    usage: { type: "duration", seconds: 1.1 },
  });
  assert.deepEqual(r2, {
    slotId: 2,
    text: "Second clause ready.",
    source: "streaming",
    usage: { type: "duration", seconds: 1.4 },
  });
  assert.equal(usages.length, 2);
  assert.equal(wavFallbackCalls.length, 0);
  assert.equal(interims[interims.length - 1], "");

  await adapter.disconnect();
});

test("OpenAiRealtimeSttAdapter falls back to local WAV on .failed, 3s commit timeout, disconnect, and never commits empty buffers", async () => {
  const { connectWebRtc, transports } = createFakeTransportConnector("rtc_fb_1");
  const statuses: LiveModule.StreamingSttStatus[] = [];
  const wavReplies = ["From WAV after failed", "From WAV after timeout", "From WAV after drop", "From WAV empty guard"];
  let wavIdx = 0;

  const adapter = new live.OpenAiRealtimeSttAdapter({
    callbacks: {
      onInterimText: () => {},
      onStatusChange: (s) => statuses.push(s),
    },
    commitTimeoutMs: 60,
    transcribeFallbackWav: async () => wavReplies[wavIdx++] ?? "",
    connectWebRtc,
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
  });

  await adapter.ensureConnected("t1");
  const t = transports[0];
  const wav = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/wav" });

  // 1. Empty-buffer commit guard: emittedSamples === 0 must NEVER send input_audio_buffer.commit!
  const emptyRes = await adapter.commitSlot({ slotId: 0, fallbackWav: null, emittedSamples: 0 });
  assert.deepEqual(emptyRes, { slotId: 0, text: "", source: "batch_fallback" });
  assert.equal(t.sent.length, 0, "must never send input_audio_buffer.commit on empty buffer");

  // 2. .failed event seamlessly falls back to WAV
  const pFail = adapter.commitSlot({ slotId: 1, fallbackWav: wav, emittedSamples: 8_000 });
  t.emitEvent({ type: "input_audio_buffer.committed", item_id: "item_fail" });
  t.emitEvent({
    type: "conversation.item.input_audio_transcription.failed",
    item_id: "item_fail",
    error: { message: "transient model error" },
  });
  assert.deepEqual(await pFail, { slotId: 1, text: "From WAV after failed", source: "batch_fallback" });

  // 3. Missing .completed past commitTimeoutMs falls back to WAV
  const pTimeout = adapter.commitSlot({ slotId: 2, fallbackWav: wav, emittedSamples: 8_000 });
  t.emitEvent({ type: "input_audio_buffer.committed", item_id: "item_slow" });
  assert.deepEqual(await pTimeout, { slotId: 2, text: "From WAV after timeout", source: "batch_fallback" });

  // 4. Peer disconnect fails over pending commits to WAV; transient drop returns to idle (Minor #1)
  const pDrop = adapter.commitSlot({ slotId: 3, fallbackWav: wav, emittedSamples: 8_000 });
  t.emitState("disconnected");
  assert.deepEqual(await pDrop, { slotId: 3, text: "From WAV after drop", source: "batch_fallback" });
  assert.equal(adapter.getStatus(), "idle", "first involuntary drop returns to idle for backoff retry");
  assert.ok(statuses.includes("idle"));

  await adapter.disconnect();
});

test("OpenAiRealtimeSttAdapter rejects when both streaming and WAV fallback fail (preserving M4 safety), cleans up on resetTurn, and hangs up after idle", async () => {
  const { connectWebRtc, transports } = createFakeTransportConnector("rtc_idle_1");
  const deleteCalls: Array<{ url: string; method: string; body: string }> = [];
  let abortedFallback = false;

  const adapter = new live.OpenAiRealtimeSttAdapter({
    callbacks: { onInterimText: () => {} },
    commitTimeoutMs: 50,
    idleHangupMs: 60,
    transcribeFallbackWav: async (_wav, signal) => {
      if (abortedFallback) {
        return await new Promise<string>((_res, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }
      throw new Error("Both streaming and WAV failed");
    },
    connectWebRtc,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      deleteCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: String(init?.body ?? ""),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });

  await adapter.ensureConnected("t1");
  const t = transports[0];
  const wav = new Blob([new Uint8Array([9, 9])], { type: "audio/wav" });

  // Dual failure rejects so caller's M4 guard preserves draft instead of submitting partial text
  const pDualFail = adapter.commitSlot({ slotId: 1, fallbackWav: wav, emittedSamples: 4_000 });
  t.emitEvent({ type: "input_audio_buffer.committed", item_id: "item_err" });
  t.emitEvent({ type: "conversation.item.input_audio_transcription.failed", item_id: "item_err" });
  await assert.rejects(pDualFail, /Both streaming and WAV failed/);

  // resetTurn clears buffer and aborts any in-flight fallback
  abortedFallback = true;
  const pCancel = adapter.commitSlot({ slotId: 2, fallbackWav: wav, emittedSamples: 4_000 });
  adapter.resetTurn({ clearBuffer: true });
  const cancelRes = await pCancel;
  assert.equal(cancelRes.text, "");
  assert.deepEqual(t.sent[t.sent.length - 1], { type: "input_audio_buffer.clear" });

  // Idle hangup closes PC and sends DELETE /api/voice/realtime/session, returning status to "idle" for lazy reconnect
  await adapter.closeAudioGate();
  assert.equal(t.tracks[t.tracks.length - 1], null);
  await new Promise((r) => setTimeout(r, 110));

  assert.equal(adapter.getStatus(), "idle", "idle hangup must return to idle (not fallback) so next speech reconnects lazily");
  assert.equal(t.closedCount(), 1);
  assert.equal(deleteCalls.length, 1);
  assert.equal(deleteCalls[0].method, "DELETE");
  assert.equal(deleteCalls[0].url, "/api/voice/realtime/session");
  assert.deepEqual(JSON.parse(deleteCalls[0].body), { callId: "rtc_idle_1" });
});

test("Advisor R1 M2: timed-out unmatched commit leaves FIFO tombstone so late committed + completed never shifts into slot N+1", async () => {
  const { connectWebRtc, transports } = createFakeTransportConnector("rtc_m2_fifo");
  const wav = new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" });

  const adapter = new live.OpenAiRealtimeSttAdapter({
    callbacks: { onInterimText: () => {} },
    commitTimeoutMs: 55,
    transcribeFallbackWav: async () => "Slot 1 from WAV fallback",
    connectWebRtc,
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
  });

  await adapter.ensureConnected("t1");
  const t = transports[0];

  // Slot 1 commits, never receives committed within 55ms -> times out and resolves via WAV fallback.
  const p1 = adapter.commitSlot({ slotId: 1, fallbackWav: wav, emittedSamples: 8_000 });
  const r1 = await p1;
  assert.deepEqual(r1, { slotId: 1, text: "Slot 1 from WAV fallback", source: "batch_fallback" });

  // Now Slot 2 commits!
  const p2 = adapter.commitSlot({ slotId: 2, fallbackWav: wav, emittedSamples: 8_000 });

  // OpenAI delivers the LATE committed + completed for Slot 1 first, then committed + completed for Slot 2!
  t.emitEvent({ type: "input_audio_buffer.committed", item_id: "item_late_1" });
  t.emitEvent({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item_late_1",
    transcript: "Stale slot 1 transcript that MUST NOT land in slot 2",
  });

  t.emitEvent({ type: "input_audio_buffer.committed", item_id: "item_real_2" });
  t.emitEvent({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item_real_2",
    transcript: "Exact slot 2 transcript.",
  });

  const r2 = await p2;
  assert.deepEqual(r2, { slotId: 2, text: "Exact slot 2 transcript.", source: "streaming" });
  await adapter.disconnect();
});

test("Advisor R1 M1 & Minors #1/#6: discardUncommitted preserves pending commits, 3-strike drop backoff locks only on 3rd failure, and connect failure cleans up minted callId", async () => {
  // 1. discardUncommitted clears uncommitted buffer without blanking pending commits
  const { connectWebRtc, transports } = createFakeTransportConnector("rtc_m1_clear");
  const interims: string[] = [];
  const wav = new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" });

  const adapter = new live.OpenAiRealtimeSttAdapter({
    callbacks: { onInterimText: (txt) => interims.push(txt) },
    commitTimeoutMs: 500,
    transcribeFallbackWav: async () => "wav",
    connectWebRtc,
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
  });

  await adapter.ensureConnected("t1");
  const t = transports[0];
  const p1 = adapter.commitSlot({ slotId: 1, fallbackWav: wav, emittedSamples: 8_000 });
  t.emitEvent({ type: "input_audio_buffer.committed", item_id: "item_pending_1" });
  t.emitEvent({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_cough", delta: "uh" });
  assert.equal(interims[interims.length - 1], "uh");

  adapter.discardUncommitted();
  assert.deepEqual(t.sent[t.sent.length - 1], { type: "input_audio_buffer.clear" });
  assert.equal(interims[interims.length - 1], "");

  // Pending slot 1 still completes cleanly!
  t.emitEvent({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item_pending_1",
    transcript: "Pending slot stayed intact.",
  });
  assert.deepEqual(await p1, { slotId: 1, text: "Pending slot stayed intact.", source: "streaming" });
  await adapter.disconnect();

  // 2. Minor #1: involuntary drops retry with exponential backoff and lock to fallback only after 3rd consecutive failure
  let now = 10_000;
  let connectAttempts = 0;
  const { connectWebRtc: connRetry, transports: retryTransports } = createFakeTransportConnector("rtc_retry");
  const retryAdapter = new live.OpenAiRealtimeSttAdapter({
    callbacks: { onInterimText: () => {} },
    maxConsecutiveFailures: 3,
    retryBackoffBaseMs: 1_000,
    now: () => now,
    transcribeFallbackWav: async () => "",
    connectWebRtc: async (opts) => {
      connectAttempts += 1;
      return connRetry(opts);
    },
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
  });

  // Strike 1 drop -> idle with 1000ms backoff
  assert.equal(await retryAdapter.ensureConnected("t1"), true);
  retryTransports[0].emitState("disconnected");
  assert.equal(retryAdapter.getStatus(), "idle");
  assert.equal(await retryAdapter.ensureConnected("t1"), false, "blocked during 1000ms backoff");
  now += 1_000;
  assert.equal(await retryAdapter.ensureConnected("t1"), true, "reconnects after backoff expires");
  assert.equal(connectAttempts, 2);

  // Strike 1 again (successful connect reset counter), then fail 3 times in a row without succeeding!
  let failAttempts = 0;
  const failingAdapter = new live.OpenAiRealtimeSttAdapter({
    callbacks: { onInterimText: () => {} },
    maxConsecutiveFailures: 3,
    retryBackoffBaseMs: 100,
    now: () => now,
    transcribeFallbackWav: async () => "",
    connectWebRtc: async () => {
      failAttempts += 1;
      throw new Error("ICE failed");
    },
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
  });
  assert.equal(await failingAdapter.ensureConnected("t1"), false);
  assert.equal(failingAdapter.getStatus(), "idle"); // strike 1
  now += 100;
  assert.equal(await failingAdapter.ensureConnected("t1"), false);
  assert.equal(failingAdapter.getStatus(), "idle"); // strike 2
  now += 200;
  assert.equal(await failingAdapter.ensureConnected("t1"), false);
  assert.equal(failingAdapter.getStatus(), "fallback", "3rd consecutive failure locks to batch fallback");
  assert.equal(failAttempts, 3);
  now += 100_000;
  assert.equal(await failingAdapter.ensureConnected("t1"), false, "locked in fallback does not retry");
  assert.equal(failAttempts, 3);
  await retryAdapter.disconnect();

  // 3. Minor #6: if sdpExchange mints a callId and connectWebRtc fails afterward, DELETE cleans up the server call!
  const orphanDeletes: string[] = [];
  const orphanAdapter = new live.OpenAiRealtimeSttAdapter({
    callbacks: { onInterimText: () => {} },
    transcribeFallbackWav: async () => "",
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        orphanDeletes.push(String(init.body ?? ""));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ sdp: "v=0\r\n", callId: "rtc_orphan_99", maxDurationMs: 900_000 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch,
    connectWebRtc: async (opts) => {
      await opts.sdpExchange("v=0\r\n", new AbortController().signal);
      throw new Error("Data channel open timed out");
    },
  });
  assert.equal(await orphanAdapter.ensureConnected("t1"), false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(orphanDeletes.length, 1);
  assert.deepEqual(JSON.parse(orphanDeletes[0]), { callId: "rtc_orphan_99" });
});
