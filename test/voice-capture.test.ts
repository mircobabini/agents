// Unit tests for Voice Mode continuous PCM pre-roll ring buffer, silence trimming,
// 16-bit mono WAV encoding, VoicePcmCapture segmentation, and AudioWorklet fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type * as VoiceCaptureModule from "../lib/voice-capture";
import type * as TranscribeModule from "../lib/transcribe";
import type * as VoiceModule from "../lib/voice";

const vc: typeof VoiceCaptureModule = await import("../lib/voice-capture" + ".ts");
const transcribe: typeof TranscribeModule = await import("../lib/transcribe" + ".ts");
const voice: typeof VoiceModule = await import("../lib/voice" + ".ts");

function makeTone(sampleCount: number, amplitude: number, freqHz = 440, sampleRate = 16_000): Float32Array {
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

test("PcmRingBuffer handles writes, wrap-around, partial reads, oversized writes, and clear", () => {
  const ring = new vc.PcmRingBuffer(8);
  assert.equal(ring.capacity, 8);
  assert.equal(ring.length, 0);
  assert.deepEqual([...ring.readLast()], []);

  // Partial fill
  ring.write(new Float32Array([1, 2, 3, 4, 5]));
  assert.equal(ring.length, 5);
  assert.deepEqual([...ring.readLast()], [1, 2, 3, 4, 5]);
  assert.deepEqual([...ring.readLast(3)], [3, 4, 5]);

  // Wrap-around across boundary
  ring.write(new Float32Array([6, 7, 8, 9, 10]));
  assert.equal(ring.length, 8);
  assert.equal(ring.totalWritten, 10);
  assert.deepEqual([...ring.readLast()], [3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual([...ring.readLast(4)], [7, 8, 9, 10]);

  // Second wrap-around
  ring.write(new Float32Array([11, 12, 13]));
  assert.deepEqual([...ring.readLast()], [6, 7, 8, 9, 10, 11, 12, 13]);

  // Single write larger than capacity keeps only newest `capacity` samples
  ring.write(new Float32Array([20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]));
  assert.equal(ring.length, 8);
  assert.deepEqual([...ring.readLast()], [23, 24, 25, 26, 27, 28, 29, 30]);

  // Clear empties readable buffer while retaining totalWritten counter
  const writtenBefore = ring.totalWritten;
  ring.clear();
  assert.equal(ring.length, 0);
  assert.equal(ring.totalWritten, writtenBefore);
  assert.deepEqual([...ring.readLast()], []);
});

test("resamplePcm downsamples 48 kHz and 44.1 kHz cleanly to 16 kHz", () => {
  // 48 kHz -> 16 kHz (3:1 exact boxcar average)
  const input48 = new Float32Array(4800);
  input48.fill(0.5);
  const out16 = vc.resamplePcm(input48, 48_000, 16_000);
  assert.equal(out16.length, 1600);
  assert.ok(Math.abs(out16[0] - 0.5) < 1e-6);
  assert.ok(Math.abs(out16[out16.length - 1] - 0.5) < 1e-6);

  // 44.1 kHz -> 16 kHz (fractional ratio)
  const input44 = makeTone(4410, 0.4, 300, 44_100);
  const outFrom44 = vc.resamplePcm(input44, 44_100, 16_000);
  assert.equal(outFrom44.length, 1600);
  assert.ok(vc.computePcmRms(outFrom44) > 0.25);

  // Identity sample rate returns an independent copy
  const same = vc.resamplePcm(out16, 16_000, 16_000);
  assert.equal(same.length, out16.length);
  same[0] = 0;
  assert.ok(Math.abs(out16[0] - 0.5) < 1e-6);
});

test("trimSilencePcm strips leading and trailing dead air while preserving natural pads", () => {
  const sr = 16_000;
  const leadSilence = new Float32Array(sr * 3); // 3s dead air
  const speech = makeTone(sr * 1, 0.25, 440, sr); // 1s speech
  const trailSilence = new Float32Array(sr * 2); // 2s dead air
  const full = new Float32Array(leadSilence.length + speech.length + trailSilence.length);
  full.set(leadSilence, 0);
  full.set(speech, leadSilence.length);
  full.set(trailSilence, leadSilence.length + speech.length);

  const trimmed = vc.trimSilencePcm(full, sr);
  // Expect ~1s speech + 180ms lead pad + 220ms trail pad = ~1.4s (well under 6s original!)
  const expectedMin = Math.round(sr * 1.3);
  const expectedMax = Math.round(sr * 1.5);
  assert.ok(trimmed.length >= expectedMin && trimmed.length <= expectedMax, `unexpected trimmed length ${trimmed.length}`);
  assert.ok(vc.computePcmRms(trimmed) > 0.1);

  // Pure silence returns empty unless keepIfSilent is true
  const pureSilence = new Float32Array(sr);
  assert.equal(vc.trimSilencePcm(pureSilence, sr).length, 0);
  assert.equal(vc.trimSilencePcm(pureSilence, sr, { keepIfSilent: true }).length, sr);
});

test("encodeWavBytes and encodeWavPcm16 produce valid 16-bit mono 16 kHz RIFF/WAVE accepted by /api/transcribe", async () => {
  const samples = new Float32Array([-1.5, -1.0, -0.5, 0, 0.5, 1.0, 1.5]);
  const bytes = vc.encodeWavBytes(samples, 16_000);
  assert.equal(bytes.byteLength, 44 + samples.length * 2);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (start: number, len: number) => String.fromCharCode(...bytes.slice(start, start + len));
  assert.equal(ascii(0, 4), "RIFF");
  assert.equal(view.getUint32(4, true), 36 + samples.length * 2);
  assert.equal(ascii(8, 4), "WAVE");
  assert.equal(ascii(12, 4), "fmt ");
  assert.equal(view.getUint32(16, true), 16);
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), 16_000);
  assert.equal(view.getUint32(28, true), 32_000);
  assert.equal(view.getUint16(32, true), 2);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(ascii(36, 4), "data");
  assert.equal(view.getUint32(40, true), samples.length * 2);

  // Verify clamped 16-bit signed PCM values
  assert.equal(view.getInt16(44, true), -32768);
  assert.equal(view.getInt16(46, true), -32768);
  assert.equal(view.getInt16(48, true), -16384);
  assert.equal(view.getInt16(50, true), 0);
  assert.equal(view.getInt16(52, true), 16384);
  assert.equal(view.getInt16(54, true), 32767);
  assert.equal(view.getInt16(56, true), 32767);

  const blob = vc.encodeWavPcm16(samples, 16_000);
  assert.equal(blob.type, "audio/wav");
  assert.equal(blob.size, bytes.byteLength);
  // Confirm lib/transcribe.ts recognizes audio/wav as dictation.wav
  assert.equal(transcribe.dictationFileName(blob.type), "dictation.wav");
});

test("VoicePcmCapture preserves 1.5s pre-roll on barge-in, never auto-arms on noise, and enforces consumed watermark", () => {
  const sr = 16_000;
  let maxReachedCalls = 0;
  const capture = new vc.VoicePcmCapture({
    sampleRate: sr,
    preRollMs: 1500,
    maxSegmentMs: 5000,
    onMaxSegmentReached: () => { maxReachedCalls += 1; },
  });

  // 1. Feed 2.0s of continuous audio while NOT capturing (simulates TTS playback before barge-in):
  //    first 0.5s = 0.05 amplitude (old), next 1.5s = 0.35 amplitude (user opening words during barge-in window).
  capture.pushSamples(new Float32Array(sr * 0.5).fill(0.05), sr);
  capture.pushSamples(makeTone(sr * 1.5, 0.35, 300, sr), sr);
  assert.equal(capture.ringBufferedSamples, sr * 1.5);
  assert.equal(capture.isCapturing, false);

  // Barge-in triggers: beginUtterance prepends the 1.5s pre-roll, then 0.5s more speech arrives.
  capture.beginUtterance({ preRollMs: 1500 });
  capture.pushSamples(makeTone(sr * 0.5, 0.4, 500, sr), sr);

  const raw = capture.takeRawPcm({ trimSilence: false });
  assert.ok(raw);
  assert.equal(raw.length, sr * 2.0, "must preserve exact 1.5s pre-roll + 0.5s post-trigger speech");
  // Old 0.05 segment was overwritten; start of raw is the newer 0.35 sine tone.
  assert.ok(vc.computePcmRms(raw, 0, 1600) > 0.2);

  // Immediately after takeRawPcm, consumed watermark equals totalWritten so a follow-up beginUtterance
  // cannot re-include already-extracted audio!
  assert.equal(capture.unconsumedRingSamples, 0);
  capture.beginUtterance({ preRollMs: 1500 });
  assert.equal(capture.bufferedSamples, 0, "beginUtterance must clamp preRoll to unconsumed watermark");
  capture.discardUtterance();

  // 2. VAD-driven arming after idle silence strips dead air cleanly.
  for (let i = 0; i < 6; i++) {
    capture.pushSamples(new Float32Array(sr * 0.5), sr); // 3s silence
  }
  assert.equal(capture.isCapturing, false, "pushSamples must never auto-arm without VAD");
  const onset = makeTone(1600, 0.25, 440, sr); // 100ms onset
  capture.pushSamples(onset, sr);
  assert.equal(capture.isCapturing, false, "capture arms only from explicit beginUtterance");
  capture.beginUtterance({ preRollMs: 1500 });
  assert.equal(capture.isCapturing, true);
  assert.equal(capture.bufferedSamples, sr * 1.5);

  const segWav = capture.takeSegment({ trimSilence: true });
  assert.ok(segWav);
  assert.equal(segWav.type, "audio/wav");
  // Trimmed WAV should be far smaller than 3s+ (180ms lead pad + 100ms speech = ~280ms -> ~9 KB)
  assert.ok(segWav.size < 20_000, `trimmed WAV should strip leading silence, got ${segWav.size} bytes`);

  // 3. setPaused(true) clears ring buffer and ignores muted audio
  capture.pushSamples(makeTone(sr * 0.5, 0.3, 440, sr), sr);
  assert.ok(capture.ringBufferedSamples > 0);
  capture.setPaused(true);
  assert.equal(capture.ringBufferedSamples, 0);
  assert.equal(capture.unconsumedRingSamples, 0);
  capture.pushSamples(makeTone(sr * 0.5, 0.3, 440, sr), sr);
  assert.equal(capture.ringBufferedSamples, 0);

  // 4. maxSegmentMs fires callback when continuous speech reaches cap
  capture.setPaused(false);
  capture.beginUtterance({ preRollMs: 0 });
  capture.pushSamples(makeTone(sr * 5.2, 0.2, 440, sr), sr);
  assert.equal(maxReachedCalls, 1);
});

test("Advisor R1 M2: production chunk loop emits 0 duplicate tails on single clause and 0 overlap across two clauses", () => {
  const sr = 16_000;
  const tickMs = 60;
  const tickSamples = (sr * tickMs) / 1000; // 960 samples per 60ms tick
  const vadConfig = voice.resolveVadConfig({ cadence: "normal" }); // chunkPauseMs=1200, silenceCommitMs=2200

  // Helper replicating the exact production AudioWorklet VAD poll loop in use-voice-mode.ts.
  const runSim = (timeline: Array<{ ms: number; amplitude: number; tagValue?: number }>) => {
    const capture = new vc.VoicePcmCapture({ sampleRate: sr, preRollMs: 1500 });
    let vad = voice.createVadState(0);
    let now = 0;
    const chunks: Float32Array[] = [];
    const commitClips: Array<Float32Array | null> = [];

    for (const seg of timeline) {
      const steps = Math.round(seg.ms / tickMs);
      for (let i = 0; i < steps; i++) {
        now += tickMs;
        const frame =
          seg.tagValue !== undefined
            ? new Float32Array(tickSamples).fill(seg.tagValue)
            : seg.amplitude > 0
              ? makeTone(tickSamples, seg.amplitude, 440, sr)
              : new Float32Array(tickSamples);
        capture.pushSamples(frame, sr);

        const res = voice.stepVad(vad, capture.getLatestRms(), now, vadConfig);
        vad = res.next;

        if (res.next.speechStartedAt === null && !res.next.speechDetected && capture.isCapturing) {
          capture.discardUtterance({ clearRing: false });
        }
        const hasFreshSpeechAfterChunk =
          !res.next.speechDetected || res.next.lastSpeechAt !== res.next.lastChunkedSpeechAt;
        if (res.next.speechStartedAt !== null && !capture.isCapturing && hasFreshSpeechAfterChunk) {
          capture.beginUtterance({ preRollMs: 1500 });
        }

        if (res.shouldChunk) {
          const out = capture.takeRawPcm({ trimSilence: true, keepCapturing: false });
          if (out) chunks.push(out);
          continue;
        }
        if (res.shouldCommit) {
          const tail = capture.takeRawPcm({
            trimSilence: true,
            keepIfSilent: false,
            includeRingFallback: true,
            keepCapturing: false,
          });
          commitClips.push(tail);
          break;
        }
        if (res.shouldRollover && !res.next.speechDetected) {
          capture.discardUtterance({ clearRing: false });
        }
      }
    }
    return { capture, chunks, commitClips };
  };

  // (a) Single clause (960ms) followed by 2400ms silence -> exactly 1 chunk at 1.2s pause, 0 duplicate tail at 2.2s commit!
  const single = runSim([
    { ms: 960, amplitude: 0.25 },
    { ms: 2400, amplitude: 0 },
  ]);
  assert.equal(single.chunks.length, 1, "single clause must emit exactly 1 chunk at chunkPauseMs");
  assert.deepEqual(single.commitClips, [null], "commit after silent tail must produce 0 duplicate tail audio");

  // (b) Two distinct clauses (clause 1 tagged +0.25 DC, clause 2 tagged -0.50 DC) separated by 1320ms pause:
  //     chunk 2 must have ZERO samples from clause 1 (+0.25)!
  const twoClauses = runSim([
    { ms: 900, amplitude: 0.25, tagValue: 0.25 },
    { ms: 1320, amplitude: 0 },
    { ms: 900, amplitude: 0.5, tagValue: -0.5 },
    { ms: 2400, amplitude: 0 },
  ]);
  assert.equal(twoClauses.chunks.length, 2, "two clauses must emit exactly 2 chunks");
  assert.deepEqual(twoClauses.commitClips, [null], "final commit after chunk 2 must emit no duplicate tail");
  const clause1Samples = twoClauses.chunks[0];
  const clause2Samples = twoClauses.chunks[1];
  assert.ok(clause1Samples.some((v) => Math.abs(v - 0.25) < 1e-4), "chunk 1 must contain clause 1 audio");
  assert.ok(clause2Samples.some((v) => Math.abs(v + 0.5) < 1e-4), "chunk 2 must contain clause 2 audio");
  assert.equal(
    clause2Samples.some((v) => Math.abs(v - 0.25) < 1e-4),
    false,
    "chunk 2 must have ZERO overlapping samples from clause 1",
  );
});

test("Advisor R1 M3: 60s of 0.020 RMS room noise and a 150ms cough spike produce 0 buffered utterance audio and 0 flushed chunks", () => {
  const sr = 16_000;
  const tickMs = 60;
  const tickSamples = (sr * tickMs) / 1000;
  const vadConfig = voice.resolveVadConfig({ cadence: "normal" });

  let maxReached = 0;
  const capture = new vc.VoicePcmCapture({
    sampleRate: sr,
    preRollMs: 1500,
    onMaxSegmentReached: () => { maxReached += 1; },
  });
  let vad = voice.createVadState(0);
  let now = 0;
  let emittedChunks = 0;

  const stepFrame = (rmsLevel: number) => {
    now += tickMs;
    const frame = new Float32Array(tickSamples).fill(rmsLevel);
    capture.pushSamples(frame, sr);
    const res = voice.stepVad(vad, capture.getLatestRms(), now, vadConfig);
    vad = res.next;

    if (res.next.speechStartedAt === null && !res.next.speechDetected && capture.isCapturing) {
      capture.discardUtterance({ clearRing: false });
    }
    const hasFreshSpeechAfterChunk =
      !res.next.speechDetected || res.next.lastSpeechAt !== res.next.lastChunkedSpeechAt;
    if (res.next.speechStartedAt !== null && !capture.isCapturing && hasFreshSpeechAfterChunk) {
      capture.beginUtterance({ preRollMs: 1500 });
    }
    if (res.shouldChunk || res.shouldCommit) {
      const seg = capture.takeRawPcm({ trimSilence: true, keepCapturing: false });
      if (seg) emittedChunks += 1;
    } else if (res.shouldRollover && !res.next.speechDetected) {
      capture.discardUtterance({ clearRing: false });
    }
  };

  // 1. 60 seconds of steady 0.020 RMS room noise (above old 0.015 auto-arm, below 0.032 VAD threshold)
  for (let i = 0; i < 1000; i++) stepFrame(0.02);
  assert.equal(capture.isCapturing, false, "room noise must never arm capture");
  assert.equal(capture.bufferedSamples, 0, "room noise must leave 0 buffered utterance samples");
  assert.equal(emittedChunks, 0);
  assert.equal(maxReached, 0);

  // 2. 150ms loud cough spike (0.12 RMS for 3 x 60ms = 180ms < 260ms minSpeechMs), then 600ms quiet
  for (let i = 0; i < 3; i++) stepFrame(0.12);
  assert.equal(capture.isCapturing, true, "transient spike arms tentatively while candidate is active");
  for (let i = 0; i < 10; i++) stepFrame(0.005);
  assert.equal(capture.isCapturing, false, "discarded once transient candidate expires without reaching minSpeechMs");
  assert.equal(capture.bufferedSamples, 0, "cough spike must leave 0 buffered utterance samples");
  assert.equal(emittedChunks, 0);
});

test("attachWorkletCapture falls back cleanly when AudioWorklet is unavailable or addModule fails, and wires worklet when present", async () => {
  const staticWorklet = readFileSync(join(process.cwd(), "public/audio/voice-ring-worklet.js"), "utf-8");
  assert.match(staticWorklet, /registerProcessor\(["']voice-ring-processor["']/);

  // 1. Missing AudioWorklet -> returns null cleanly
  const noWorkletCtx = { state: "running", sampleRate: 48_000 } as unknown as AudioContext;
  const fakeSource = { connect() {}, disconnect() {} } as unknown as MediaStreamAudioSourceNode;
  assert.equal(await vc.attachWorkletCapture({ audioCtx: noWorkletCtx, sourceNode: fakeSource }), null);

  // 2. addModule rejection -> returns null cleanly
  const prevWorkletNode = (globalThis as Record<string, unknown>).AudioWorkletNode;
  const loadedUrls: string[] = [];
  const createdNodes: FakeWorkletNode[] = [];
  let createdNodeOptions: Record<string, unknown> | undefined;
  let silentGainValue = 1;
  let disconnectedCount = 0;

  class FakeWorkletNode {
    port = { onmessage: null as ((e: MessageEvent) => void) | null };
    connect() {}
    disconnect() { disconnectedCount += 1; }
    constructor(_ctx: unknown, _name: string, options?: Record<string, unknown>) {
      createdNodes.push(this);
      createdNodeOptions = options;
    }
  }

  try {
    (globalThis as Record<string, unknown>).AudioWorkletNode = FakeWorkletNode;

    const failingCtx = {
      state: "running",
      sampleRate: 48_000,
      audioWorklet: { addModule: async () => { throw new Error("CSP blocked"); } },
    } as unknown as AudioContext;
    assert.equal(await vc.attachWorkletCapture({ audioCtx: failingCtx, sourceNode: fakeSource }), null);

    // 3. Working AudioWorklet -> loads static URL, routes through 0-gain sink, feeds capture, disposes cleanly
    const goodCtx = {
      state: "running",
      sampleRate: 48_000,
      destination: {},
      audioWorklet: {
        addModule: async (url: string) => { loadedUrls.push(url); },
      },
      createGain: () => ({
        gain: {
          get value() { return silentGainValue; },
          set value(v: number) { silentGainValue = v; },
        },
        connect() {},
        disconnect() { disconnectedCount += 1; },
      }),
    } as unknown as AudioContext;

    const attached = await vc.attachWorkletCapture({ audioCtx: goodCtx, sourceNode: fakeSource });
    assert.ok(attached);
    assert.deepEqual(loadedUrls, [vc.VOICE_RING_WORKLET_URL]);
    assert.equal(createdNodeOptions?.channelCount, 1);
    assert.equal(createdNodeOptions?.channelCountMode, "explicit");
    assert.equal(silentGainValue, 0, "worklet sink GainNode must be muted (gain = 0)");

    // Post a 48 kHz Float32 chunk through the worklet port -> downsampled into 16 kHz ring buffer!
    const createdNode = createdNodes[0];
    assert.ok(createdNode?.port.onmessage);
    createdNode.port.onmessage({ data: new Float32Array(3000).fill(0.25) } as MessageEvent);
    assert.equal(attached.capture.ringBufferedSamples, 1000);

    attached.dispose();
    assert.equal(createdNode.port.onmessage, null);
    assert.ok(disconnectedCount >= 2);
  } finally {
    if (prevWorkletNode === undefined) {
      delete (globalThis as Record<string, unknown>).AudioWorkletNode;
    } else {
      (globalThis as Record<string, unknown>).AudioWorkletNode = prevWorkletNode;
    }
  }
});

test("VoiceRingProcessor gated delay-line outputs silence when closed, replays exact pre-roll clamped to consumedAt, and drains cleanly", () => {
  const src = readFileSync(join(process.cwd(), "public/audio/voice-ring-worklet.js"), "utf-8");

  type ProcessorInstance = {
    port: {
      onmessage: ((e: { data: unknown }) => void) | null;
      postMessage: (msg: unknown) => void;
    };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
  };
  let RegisteredCtor: (new () => ProcessorInstance) | null = null;
  const posted: unknown[] = [];

  class StubAudioWorkletProcessor {
    port = {
      onmessage: null as ((e: { data: unknown }) => void) | null,
      postMessage: (msg: unknown) => { posted.push(msg); },
    };
  }

  // Evaluate the real static worklet file in a 16 kHz AudioWorkletGlobalScope stub.
  const factory = new Function(
    "AudioWorkletProcessor",
    "registerProcessor",
    "sampleRate",
    src,
  );
  factory(
    StubAudioWorkletProcessor,
    (_name: string, ctor: new () => ProcessorInstance) => { RegisteredCtor = ctor; },
    16_000,
  );

  assert.ok(RegisteredCtor, "worklet must register VoiceRingProcessor");
  const proc = new (RegisteredCtor as new () => ProcessorInstance)();

  const runQuantum = (val: number): Float32Array => {
    const inp = new Float32Array(128).fill(val);
    const out = new Float32Array(128);
    proc.process([[inp]], [[out]]);
    return out;
  };

  // 1. While gate is closed, output must be exact zeros even as audio enters the delay ring.
  for (let i = 0; i < 40; i++) {
    // 40 * 128 = 5120 samples = 320 ms at 16 kHz; tag first 20 quanta = 0.1, next 20 = 0.5
    const out = runQuantum(i < 20 ? 0.1 : 0.5);
    assert.ok(out.every((v) => v === 0), "closed gate must output exact silence");
  }

  // 2. Open gate with 160ms pre-roll (2560 samples = exact last 20 quanta tagged 0.5)
  proc.port.onmessage?.({ data: { type: "gate-open", preRollMs: 160 } });

  // Feed 10 live quanta tagged 0.8 -> output plays the 0.5 pre-roll at fixed 20-quantum delay!
  const playedDuringOpen: number[] = [];
  for (let i = 0; i < 10; i++) {
    const out = runQuantum(0.8);
    playedDuringOpen.push(Number(out[0].toFixed(2)));
  }
  assert.ok(playedDuringOpen.every((v) => v === 0.5), `expected 0.5 pre-roll playback, got ${playedDuringOpen}`);

  // 3. Trigger gate-drain: must keep playing remaining 10 quanta of 0.5 + 10 quanta of 0.8 (20 quanta total)
  //    even while new 0.99 quanta arrive for the NEXT clause!
  posted.length = 0;
  proc.port.onmessage?.({ data: { type: "gate-drain", drainId: 7 } });

  const drainedValues: number[] = [];
  for (let i = 0; i < 22; i++) {
    const out = runQuantum(0.99);
    drainedValues.push(Number(out[0].toFixed(2)));
  }

  const drainEvents = posted.filter(
    (m): m is { type: string; drainId: number; samplesEmitted: number; durationMs: number } =>
      Boolean(m && typeof m === "object" && (m as { type?: unknown }).type === "gate-drained"),
  );
  assert.equal(drainEvents.length, 1);
  assert.equal(drainEvents[0].drainId, 7);
  // Total emitted = 10 open quanta + 20 drain quanta = 30 * 128 = 3840 samples (240ms)
  assert.equal(drainEvents[0].samplesEmitted, 3840);
  // First 10 drain quanta are remaining 0.5, next 10 are 0.8, last 2 (after drain finished) are silence 0!
  assert.ok(drainedValues.slice(0, 10).every((v) => v === 0.5));
  assert.ok(drainedValues.slice(10, 20).every((v) => v === 0.8));
  assert.ok(drainedValues.slice(20, 22).every((v) => v === 0), "output must return to silence immediately after drain");
  assert.equal(drainedValues.includes(0.99), false, "drain must NOT emit post-drain next-clause audio");

  // 4. Opening gate again with 1500ms pre-roll MUST clamp to consumedAt watermark (only the 22 quanta of 0.99!)
  proc.port.onmessage?.({ data: { type: "gate-open", preRollMs: 1500 } });
  const nextClauseFirstOut = runQuantum(0.33);
  assert.equal(Number(nextClauseFirstOut[0].toFixed(2)), 0.99, "second open must clamp to consumedAt and never replay 0.8/0.5");

  // 5. set-paused clears delay ring and immediately returns output to silence
  proc.port.onmessage?.({ data: { type: "set-paused", paused: true } });
  const pausedOut = runQuantum(0.77);
  assert.ok(pausedOut.every((v) => v === 0));
});

test("attachWorkletCapture wires MediaStreamAudioDestinationNode delayTrack and gate control methods", async () => {
  const prevWorkletNode = (globalThis as Record<string, unknown>).AudioWorkletNode;
  const postedToWorklet: unknown[] = [];
  let workletOnMessage: ((e: MessageEvent) => void) | null = null;
  let trackStopped = false;
  const fakeDelayTrack = {
    id: "delay-track",
    kind: "audio",
    stop: () => { trackStopped = true; },
  } as unknown as MediaStreamTrack;

  class FakeGateWorkletNode {
    port = {
      get onmessage() { return workletOnMessage; },
      set onmessage(fn: ((e: MessageEvent) => void) | null) { workletOnMessage = fn; },
      postMessage: (msg: unknown) => {
        postedToWorklet.push(msg);
        if (msg && typeof msg === "object" && (msg as { type?: unknown }).type === "gate-drain") {
          const id = (msg as { drainId: number }).drainId;
          queueMicrotask(() => {
            workletOnMessage?.({
              data: { type: "gate-drained", drainId: id, samplesEmitted: 4096, durationMs: 256 },
            } as MessageEvent);
          });
        }
      },
    };
    connect() {}
    disconnect() {}
  }

  try {
    (globalThis as Record<string, unknown>).AudioWorkletNode = FakeGateWorkletNode;
    const fakeSource = { connect() {}, disconnect() {} } as unknown as MediaStreamAudioSourceNode;
    const ctx = {
      state: "running",
      sampleRate: 16_000,
      destination: {},
      audioWorklet: { addModule: async () => {} },
      createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
      createMediaStreamDestination: () => ({
        stream: { getAudioTracks: () => [fakeDelayTrack] },
      }),
    } as unknown as AudioContext;

    const attached = await vc.attachWorkletCapture({ audioCtx: ctx, sourceNode: fakeSource });
    assert.ok(attached);
    assert.equal(attached.delayTrack, fakeDelayTrack);

    attached.openGate(1500);
    const drain = await attached.drainGate();
    assert.deepEqual(drain, { samplesEmitted: 4096, durationMs: 256 });
    attached.closeGate({ advanceWatermark: true });
    attached.setPaused(true);

    assert.deepEqual(postedToWorklet, [
      { type: "gate-open", preRollMs: 1500 },
      { type: "gate-drain", drainId: 1 },
      { type: "gate-close", advanceWatermark: true, clearRing: false },
      { type: "set-paused", paused: true },
    ]);

    attached.dispose();
    assert.equal(trackStopped, true);
  } finally {
    if (prevWorkletNode === undefined) {
      delete (globalThis as Record<string, unknown>).AudioWorkletNode;
    } else {
      (globalThis as Record<string, unknown>).AudioWorkletNode = prevWorkletNode;
    }
  }
});

test("Advisor R1 M3 & M4: resumeFromWatermark skips 0 samples across max-segment rollover, and trimTrailingMs drains normal silence-committed utterance in <400ms", () => {
  const src = readFileSync(join(process.cwd(), "public/audio/voice-ring-worklet.js"), "utf-8");

  type ProcessorInstance = {
    port: {
      onmessage: ((e: { data: unknown }) => void) | null;
      postMessage: (msg: unknown) => void;
    };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
  };
  const makeProcessor = (sr = 16_000) => {
    let RegisteredCtor: (new () => ProcessorInstance) | null = null;
    const posted: unknown[] = [];
    class StubProc {
      port = {
        onmessage: null as ((e: { data: unknown }) => void) | null,
        postMessage: (msg: unknown) => { posted.push(msg); },
      };
    }
    const factory = new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", src);
    factory(StubProc, (_n: string, ctor: new () => ProcessorInstance) => { RegisteredCtor = ctor; }, sr);
    return { proc: new (RegisteredCtor as unknown as new () => ProcessorInstance)(), posted };
  };

  // --- M3: Max-segment rollover with resumeFromWatermark skips ZERO samples ---
  {
    const { proc, posted } = makeProcessor(16_000);
    let sampleSeq = 1;
    const emitted: number[] = [];

    const stepQuantum = (collectOutput: boolean) => {
      const inp = new Float32Array(128);
      for (let i = 0; i < 128; i++) inp[i] = sampleSeq++;
      const out = new Float32Array(128);
      proc.process([[inp]], [[out]]);
      if (collectOutput) {
        for (let i = 0; i < 128; i++) {
          if (out[i] !== 0) emitted.push(out[i]);
        }
      }
    };

    // Prime 450ms (56 quanta * 128 = 7168 samples) while closed
    for (let i = 0; i < 56; i++) stepQuantum(false);
    // Open with 450ms pre-roll (56 quanta lag) and stream 40 quanta of continuous speech
    proc.port.onmessage?.({ data: { type: "gate-open", preRollMs: 448 } });
    for (let i = 0; i < 40; i++) stepQuantum(true);

    // Max-segment rollover drain (trimTrailingMs = 0) while user keeps speaking continuously!
    posted.length = 0;
    proc.port.onmessage?.({ data: { type: "gate-drain", drainId: 1 } });
    let drained = false;
    while (!drained) {
      stepQuantum(true);
      drained = posted.some((m) => m && typeof m === "object" && (m as { type?: unknown }).type === "gate-drained");
    }

    // Simulate 180ms RTP settle (~22 quanta) of continuous speech BEFORE reopening with resumeFromWatermark!
    for (let i = 0; i < 22; i++) stepQuantum(true);

    // Reopen with resumeFromWatermark: true and stream 60 more quanta, then final drain
    proc.port.onmessage?.({ data: { type: "gate-open", resumeFromWatermark: true } });
    for (let i = 0; i < 60; i++) stepQuantum(true);
    posted.length = 0;
    proc.port.onmessage?.({ data: { type: "gate-drain", drainId: 2 } });
    drained = false;
    while (!drained) {
      stepQuantum(true);
      drained = posted.some((m) => m && typeof m === "object" && (m as { type?: unknown }).type === "gate-drained");
    }

    // Verify EVERY SINGLE sample from emitted[0] to emitted[last] is strictly consecutive (+1) — 0 dropped, 0 duplicated!
    assert.ok(emitted.length > 20_000);
    for (let i = 1; i < emitted.length; i++) {
      assert.equal(
        emitted[i],
        emitted[i - 1] + 1,
        `discontinuity at index ${i}: prev=${emitted[i - 1]}, cur=${emitted[i]} (expected 0 dropped/duplicated samples)`,
      );
    }
  }

  // --- M4: Normal silence-committed utterance drains in <400ms (0ms extra drain after 2.2s cadence silence) ---
  {
    const sr = 16_000;
    const { proc, posted } = makeProcessor(sr);
    const runNQuanta = (count: number, val: number) => {
      for (let i = 0; i < count; i++) {
        const inp = new Float32Array(128).fill(val);
        const out = new Float32Array(128);
        proc.process([[inp]], [[out]]);
      }
    };

    // 450ms pre-roll (~56 quanta) + 1s speech (125 quanta) + 2.2s cadence silence (275 quanta)
    runNQuanta(56, 0.25);
    proc.port.onmessage?.({ data: { type: "gate-open", preRollMs: 450 } });
    runNQuanta(125, 0.4);
    runNQuanta(275, 0.0);

    // Drain with trimTrailingMs = 2200 - 250 = 1950ms -> already past voiced+250ms, finishes in 0 quanta (0ms < 400ms)!
    posted.length = 0;
    proc.port.onmessage?.({ data: { type: "gate-drain", drainId: 9, trimTrailingMs: 1950 } });
    let drainQuanta = 0;
    while (
      !posted.some((m) => m && typeof m === "object" && (m as { type?: unknown }).type === "gate-drained") &&
      drainQuanta < 100
    ) {
      runNQuanta(1, 0.0);
      drainQuanta += 1;
    }
    const drainMs = ((drainQuanta * 128) / sr) * 1000;
    assert.ok(drainMs < 400, `expected <400ms drain time after cadence silence, got ${drainMs}ms`);
    assert.equal(drainMs, 0, "450ms lag with 1950ms trailing silence trim finishes instantaneously (0ms)");

    // Shorter 350ms pause before Send -> trimTrailingMs = 100ms -> drains remaining ~350ms (<400ms)!
    runNQuanta(56, 0.3);
    proc.port.onmessage?.({ data: { type: "gate-open", preRollMs: 450 } });
    runNQuanta(50, 0.4);
    runNQuanta(44, 0.0); // ~352ms silence
    posted.length = 0;
    proc.port.onmessage?.({ data: { type: "gate-drain", drainId: 10, trimTrailingMs: 100 } });
    let shortDrainQuanta = 0;
    while (
      !posted.some((m) => m && typeof m === "object" && (m as { type?: unknown }).type === "gate-drained") &&
      shortDrainQuanta < 200
    ) {
      runNQuanta(1, 0.0);
      shortDrainQuanta += 1;
    }
    const shortDrainMs = ((shortDrainQuanta * 128) / sr) * 1000;
    assert.ok(shortDrainMs > 200 && shortDrainMs < 400, `expected ~350ms drain (<400ms), got ${shortDrainMs}ms`);
  }
});
