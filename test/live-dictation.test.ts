// Behavioral + unit tests for live-streaming composer dictation (PR 1: Clean 2-Door Voice UX):
// - Pure live textarea span helpers (interim in-place updates, shift reconciliation, manual edit detach + suffix continuation, selection preservation, commit, revert)
// - Server /api/voice/realtime/session chat.dictation gating & threadless new-chat transcription auth
// - Mounted React + jsdom tests (including React.StrictMode) covering Advisor R1 Majors #1-#11 and synced Mic-as-Mute.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";
import type * as DictationModule from "../lib/dictation";
import type * as VoiceRealtimeModule from "../lib/voice-realtime";
import type * as VoiceRateLimitModule from "../lib/voice-rate-limit";
import type { AttachedWorkletCapture } from "../lib/voice-capture";
import type {
  StreamingSttAdapter,
  StreamingSttCommitInput,
  StreamingSttCommitResult,
  StreamingSttItemInterim,
  StreamingSttStatus,
} from "../lib/voice-live-transcribe";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;

let fakeMicByteValue = 128;
class FakeAnalyserNode {
  fftSize = 512;
  getByteTimeDomainData(buf: Uint8Array) { buf.fill(fakeMicByteValue); }
  connect() {}
  disconnect() {}
}

let fakeAudioCtxInitialState: "running" | "suspended" = "running";
let fakeAudioCtxStuckSuspended = false;
class FakeAudioContext {
  state: "running" | "suspended" | "closed" = fakeAudioCtxInitialState;
  destination = {};
  createAnalyser() { return new FakeAnalyserNode(); }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  async resume() {
    if (!fakeAudioCtxStuckSuspended) this.state = "running";
  }
  async close() { this.state = "closed"; }
}

let stoppedTracks = 0;
function makeFakeStream(): MediaStream {
  return {
    getTracks: () => [{ stop: () => { stoppedTracks += 1; } }],
    getAudioTracks: () => [{ stop: () => { stoppedTracks += 1; } }],
  } as unknown as MediaStream;
}

class FakeMediaRecorder {
  static isTypeSupported = () => true;
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start() { this.state = "recording"; }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }) });
    this.onstop?.();
  }
}

Object.defineProperty(globalThis, "window", { value: win, configurable: true });
Object.defineProperty(globalThis, "document", { value: win.document, configurable: true });
Object.defineProperty(globalThis, "navigator", {
  value: {
    userAgent: "node-jsdom",
    mediaDevices: {
      getUserMedia: async () => makeFakeStream(),
    },
  },
  configurable: true,
});
Object.defineProperty(globalThis, "HTMLElement", { value: win.HTMLElement, configurable: true });
Object.defineProperty(globalThis, "HTMLTextAreaElement", { value: win.HTMLTextAreaElement, configurable: true });
Object.defineProperty(globalThis, "Node", { value: win.Node, configurable: true });
Object.defineProperty(globalThis, "AudioContext", { value: FakeAudioContext, configurable: true });
Object.defineProperty(globalThis, "MediaRecorder", { value: FakeMediaRecorder, configurable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", { value: () => 1, configurable: true });
Object.defineProperty(globalThis, "cancelAnimationFrame", { value: () => {}, configurable: true });
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const React = (await import("react")).default;
const { StrictMode, useEffect, useRef, useState } = await import("react");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

const dictMod: typeof DictationModule = await import("../lib/dictation" + ".ts");
const rt: typeof VoiceRealtimeModule = await import("../lib/voice-realtime" + ".ts");
const rl: typeof VoiceRateLimitModule = await import("../lib/voice-rate-limit" + ".ts");
const { useDictation } = await import("../lib/use-dictation" + ".ts");
const { ComposerActions, useComposerDictation } = await import("../components/composer-actions" + ".tsx");
const { setFeatures } = await import("../lib/features-client" + ".ts");

setFeatures([
  { id: "chat.dictation", label: "Voice dictation", stage: "beta", default: false, enabled: true, override: true },
]);

after(() => {
  dom.window.close();
});

const SAMPLE_OFFER_SDP = "v=0\r\no=- 123456 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const SAMPLE_ANSWER_SDP = "v=0\r\no=- 987654 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

// ─── 1. Pure live textarea span helpers ───

test("live dictation span helpers stream in place, reconcile shifts, continue past manual edits (R1 #9), preserve selection (R1 #2), commit, and revert", () => {
  // Streaming into an empty box
  const r1 = dictMod.applyLiveDictationInterim("", null, "hello", 0, 0);
  assert.equal(r1.value, "hello");
  assert.equal(r1.caret, 5);
  assert.ok(r1.span);

  const r2 = dictMod.applyLiveDictationInterim(r1.value, r1.span, "hello world", 5, 5);
  assert.equal(r2.value, "hello world");
  assert.equal(r2.caret, 11);

  // User prepends text before the live span -> unique shift is reconciled cleanly
  const shiftedValue = "Note: " + r2.value;
  const r3 = dictMod.applyLiveDictationInterim(shiftedValue, r2.span, "hello world today", 17, 17);
  assert.equal(r3.value, "Note: hello world today");
  assert.equal(r3.caret, 23);

  // Commit finalizes punctuation in place
  const c1 = dictMod.commitLiveDictationSpan(r3.value, r3.span, "Hello world today.", 23, 23);
  assert.equal(c1.value, "Note: Hello world today.");
  assert.equal(c1.span, null);
  assert.ok(c1.committedSpan);

  // Selected text replacement + revert on Cancel restores original selection
  const sel1 = dictMod.applyLiveDictationInterim("fix old bug", null, "new", 4, 7);
  assert.equal(sel1.value, "fix new bug");
  const rev = dictMod.revertLiveDictationSpan(sel1.value, sel1.span);
  assert.equal(rev.value, "fix old bug");
  assert.equal(rev.caret, 7);

  // R1 #9: Manual edit inside live span preserves user's edit AND continues appending ONLY new trailing words
  const m1 = dictMod.applyLiveDictationInterim("fix ", null, "the auth", 4, 4);
  assert.equal(m1.value, "fix the auth");
  const userEdited = "fix the login";
  const m2 = dictMod.applyLiveDictationInterim(userEdited, m1.span, "the auth bug and deploy it", 13, 13);
  assert.equal(m2.value, "fix the login bug and deploy it");
  assert.equal(m2.span?.detached, false);
  const mc = dictMod.commitLiveDictationSpan(m2.value, m2.span, "The auth bug and deploy it.", 31, 31);
  assert.equal(mc.value, "fix the login bug and deploy it.");

  // R1 #2: adjustSelectionForRangeEdit preserves caret earlier in box instead of jumping to span end
  assert.deepEqual(dictMod.adjustSelectionForRangeEdit(2, 2, 10, 15, 22, 30), { start: 2, end: 2 });
  assert.deepEqual(dictMod.adjustSelectionForRangeEdit(15, 15, 10, 15, 22, 30), { start: 22, end: 22 });
  assert.deepEqual(dictMod.adjustSelectionForRangeEdit(18, 20, 10, 15, 22, 30), { start: 25, end: 27 });

  // Empty final commit reverts hallucinated interim back to replaced text
  const e1 = dictMod.applyLiveDictationInterim("keep", null, "uh", 4, 4);
  assert.equal(e1.value, "keep uh");
  const ec = dictMod.commitLiveDictationSpan(e1.value, e1.span, "", 7, 7);
  assert.equal(ec.value, "keep");
});

// ─── 2. Server route chat.dictation gating & threadless new-chat transcription ───

test("POST/DELETE /api/voice/realtime/session allows chat.dictation-only and threadless new chats for transcription, while strictly gating live mode", async () => {
  const registry = new rt.VoiceRealtimeCallRegistry();
  const limiter = rl.createVoiceRealtimeRateLimiter();
  const deps: VoiceRealtimeModule.VoiceRealtimeRouteDeps = {
    isVoiceEnabled: () => false,
    isDictationEnabled: () => true,
    requireThreadOwner: async () => ({ ok: true, userId: 11, isOwner: true }),
    getSession: async () => ({ userId: 11 }),
    config: { openaiApiKey: "sk-test-dictation-key" },
    callRegistry: registry,
    rateLimiter: limiter,
    fetchImpl: (async (url: string | URL | Request) => {
      if (String(url).endsWith("/hangup")) return new Response("", { status: 200 });
      return new Response(SAMPLE_ANSWER_SDP, {
        status: 201,
        headers: { "Content-Type": "text/plain", Location: "/v1/realtime/calls/rtc_dict_01" },
      });
    }) as typeof fetch,
  };

  try {
    const resOk = await rt.handleVoiceRealtimeSessionPost(
      new Request("http://127.0.0.1:3018/api/voice/realtime/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "transcription", sdp: SAMPLE_OFFER_SDP }),
      }),
      deps,
    );
    assert.equal(resOk.status, 200);
    const body = (await resOk.json()) as { callId: string; sdp: string };
    assert.equal(body.callId, "rtc_dict_01");
    assert.equal(body.sdp, SAMPLE_ANSWER_SDP);

    const res401 = await rt.handleVoiceRealtimeSessionPost(
      new Request("http://127.0.0.1:3018/api/voice/realtime/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "transcription", sdp: SAMPLE_OFFER_SDP }),
      }),
      { ...deps, getSession: async () => null },
    );
    assert.equal(res401.status, 401);

    const res400 = await rt.handleVoiceRealtimeSessionPost(
      new Request("http://127.0.0.1:3018/api/voice/realtime/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: "   ", mode: "transcription", sdp: SAMPLE_OFFER_SDP }),
      }),
      deps,
    );
    assert.equal(res400.status, 400);

    const resLive404 = await rt.handleVoiceRealtimeSessionPost(
      new Request("http://127.0.0.1:3018/api/voice/realtime/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: "t1", mode: "live", sdp: SAMPLE_OFFER_SDP }),
      }),
      deps,
    );
    assert.equal(resLive404.status, 404);

    const resLiveNoThread = await rt.handleVoiceRealtimeSessionPost(
      new Request("http://127.0.0.1:3018/api/voice/realtime/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "live", sdp: SAMPLE_OFFER_SDP }),
      }),
      { ...deps, isVoiceEnabled: () => true },
    );
    assert.equal(resLiveNoThread.status, 400);

    const resDel = await rt.handleVoiceRealtimeSessionDelete(
      new Request("http://127.0.0.1:3018/api/voice/realtime/session", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callId: "rtc_dict_01" }),
      }),
      deps,
    );
    assert.equal(resDel.status, 200);
    assert.deepEqual(await resDel.json(), { ok: true, hungUp: true });
  } finally {
    registry.clear();
  }
});

// ─── 3. Mounted React hook & ComposerActions behavioral tests ───

function makeFakeWorklet() {
  let paused = false;
  let disposed = false;
  let capturing = false;
  const openCalls: unknown[] = [];
  const closeCalls: unknown[] = [];
  const takeOpts: unknown[] = [];
  const worklet: AttachedWorkletCapture = {
    capture: {
      get isCapturing() { return capturing; },
      beginUtterance: () => { capturing = true; },
      takeSegment: (opts?: { keepCapturing?: boolean }) => {
        takeOpts.push(opts);
        capturing = Boolean(opts?.keepCapturing);
        return new Blob([new Uint8Array(64)], { type: "audio/wav" });
      },
      discardUtterance: () => { capturing = false; },
      pushSamples: () => {},
      setPaused: (p: boolean) => { paused = p; },
    } as unknown as AttachedWorkletCapture["capture"],
    delayTrack: { stop: () => {} } as unknown as MediaStreamTrack,
    ringCapacityMs: 2_500,
    openGate: (opts) => { openCalls.push(opts); },
    drainGate: async () => ({ samplesEmitted: 16_000, durationMs: 1_000 }),
    closeGate: (opts) => { closeCalls.push(opts); },
    setPaused: (p: boolean) => { paused = p; },
    dispose: () => { disposed = true; },
  };
  return { worklet, openCalls, closeCalls, takeOpts, isPaused: () => paused, isDisposed: () => disposed };
}

function makeFakeAdapter(opts: {
  onInterimText: (text: string) => void;
  onItemInterimText: (info: StreamingSttItemInterim) => void;
  onStatusChange: (s: StreamingSttStatus) => void;
}) {
  let connected = false;
  let status: StreamingSttStatus = "idle";
  let connectCount = 0;
  let disconnectCount = 0;
  const committedInputs: StreamingSttCommitInput[] = [];
  const pending = new Map<number, { resolve: (res: StreamingSttCommitResult) => void; reject: (err: Error) => void }>();

  const adapter: StreamingSttAdapter = {
    ensureConnected: async () => {
      connectCount += 1;
      status = "connecting";
      opts.onStatusChange("connecting");
      connected = true;
      status = "connected";
      opts.onStatusChange("connected");
      return true;
    },
    openAudioGate: async () => connected,
    closeAudioGate: async () => {},
    commitSlot: (input) => {
      committedInputs.push(input);
      return new Promise<StreamingSttCommitResult>((resolve, reject) => {
        pending.set(input.slotId, { resolve, reject });
      });
    },
    discardUncommitted: () => {},
    resetTurn: () => {},
    disconnect: async () => {
      disconnectCount += 1;
      connected = false;
      status = "idle";
      opts.onStatusChange("idle");
    },
    getStatus: () => status,
    isConnected: () => connected,
  };

  return {
    adapter,
    emitInterim: (text: string) => opts.onInterimText(text),
    emitItemInterim: (itemId: string, text: string, slotId: number | null = null) =>
      opts.onItemInterimText({ itemId, slotId, text }),
    simulateDrop: () => {
      connected = false;
      status = "idle";
      opts.onStatusChange("idle");
    },
    resolveCommit: (slotId: number, text: string) => {
      const entry = pending.get(slotId);
      assert.ok(entry, `expected pending commit for slot ${slotId}`);
      pending.delete(slotId);
      entry.resolve({ slotId, text, source: "streaming" });
    },
    rejectCommit: (slotId: number, message: string) => {
      const entry = pending.get(slotId);
      assert.ok(entry, `expected pending commit for slot ${slotId}`);
      pending.delete(slotId);
      entry.reject(new Error(message));
    },
    getConnectCount: () => connectCount,
    getDisconnectCount: () => disconnectCount,
    committedInputs,
  };
}

test("useDictation (R1 #4, #5, #6, #10): ordered slot release, drop/reconnect recovery, item-scoped late delta routing, and short-speech Pause capture", async () => {
  fakeMicByteValue = 128;
  stoppedTracks = 0;
  const fakeW = makeFakeWorklet();
  const interims: Array<{ slotId: number; text: string }> = [];
  const commits: Array<{ slotId: number; text: string }> = [];
  const box = {
    hook: null as unknown as ReturnType<typeof useDictation>,
    fakeA: null as unknown as ReturnType<typeof makeFakeAdapter>,
  };

  function Harness() {
    const h = useDictation(
      {
        onInterimText: (slotId, text) => interims.push({ slotId, text }),
        onSegmentCommit: (slotId, text) => commits.push({ slotId, text }),
      },
      {
        attachWorklet: async () => fakeW.worklet,
        createStreamingAdapter: (cb) => {
          box.fakeA = makeFakeAdapter(cb);
          return box.fakeA.adapter;
        },
        vadConfig: { speechThreshold: 0.02, minSpeechMs: 60, silenceCommitMs: 120 },
      },
    );
    useEffect(() => { box.hook = h; });
    return null;
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    await act(async () => { root.render(React.createElement(Harness)); });
    await act(async () => { await box.hook.start(); });
    assert.equal(box.hook.state, "recording");
    assert.equal(box.hook.mode, "streaming");

    // R1 #6: item_1 delta binds to slot 1
    await act(async () => { box.fakeA.emitItemInterim("item_1", "first clause"); });
    assert.deepEqual(interims, [{ slotId: 1, text: "first clause" }]);

    // R1 #10: Wait >180ms with quiet mic (below VAD), then Pause -> short-speech exemption still captures & commits slot 1
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    await act(async () => { box.hook.pause(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 240)); });
    assert.equal(box.fakeA.committedInputs.length, 1);

    // Resume opens slot 2 BEFORE slot 1 has resolved!
    await act(async () => { box.hook.resume(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });

    // R1 #6: Late delta for item_1 still routes to slot 1, NOT slot 2!
    await act(async () => { box.fakeA.emitItemInterim("item_1", "first clause refined", 1); });
    assert.equal(interims[interims.length - 1]?.slotId, 1);

    // R1 #5: Simulate WebRTC drop while gate is open -> mode drops to batch, gate resets, speech onset reconnects
    await act(async () => { box.fakeA.simulateDrop(); });
    assert.equal(box.hook.mode, "batch");
    const connectsBefore = box.fakeA.getConnectCount();
    const opensBefore = fakeW.openCalls.length;
    // Speak loudly -> VAD triggers reconnect + reopen gate
    fakeMicByteValue = 180;
    await act(async () => { await new Promise((r) => setTimeout(r, 150)); });
    fakeMicByteValue = 128;
    assert.ok(box.fakeA.getConnectCount() > connectsBefore, "speech onset reconnects after drop/idle hangup");
    assert.ok(fakeW.openCalls.length > opensBefore, "worklet gate reopens after reconnect");

    // Done commits slot 2
    await act(async () => { box.hook.stop(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 240)); });
    assert.equal(box.fakeA.committedInputs.length, 2);

    // R1 #4: Resolve slot 2 BEFORE slot 1 -> slot 2 buffers until slot 1 lands, then both emit in strict order!
    await act(async () => { box.fakeA.resolveCommit(2, "Second."); });
    assert.deepEqual(commits, [], "slot 2 waits for slot 1 to preserve order");
    await act(async () => { box.fakeA.resolveCommit(1, "First."); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    assert.deepEqual(commits, [
      { slotId: 1, text: "First." },
      { slotId: 2, text: "Second." },
    ]);
    assert.equal(box.hook.state, "idle");
    assert.equal(box.fakeA.getDisconnectCount(), 1);
    assert.ok(stoppedTracks >= 1);
  } finally {
    fakeMicByteValue = 128;
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test("useDictation (R1 #11): falls back cleanly to MediaRecorder when AudioContext stays suspended or AudioWorklet is unavailable", async () => {
  fakeAudioCtxInitialState = "suspended";
  fakeAudioCtxStuckSuspended = true;
  const commits: string[] = [];
  let workletAttachCalled = false;
  const box = { hook: null as unknown as ReturnType<typeof useDictation> };

  function Harness() {
    const h = useDictation(
      (text) => commits.push(text),
      {
        attachWorklet: async () => {
          workletAttachCalled = true;
          return makeFakeWorklet().worklet;
        },
        fetchImpl: (async () => Response.json({ text: "MediaRecorder Safari fallback" })) as typeof fetch,
      },
    );
    useEffect(() => { box.hook = h; });
    return null;
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    await act(async () => { root.render(React.createElement(Harness)); });
    await act(async () => { await box.hook.start(); });
    assert.equal(workletAttachCalled, false, "suspended AudioContext skips AudioWorklet and uses MediaRecorder");
    assert.equal(box.hook.state, "recording");
    assert.equal(box.hook.mode, "batch");
    assert.equal(box.hook.canPause, false);

    await act(async () => { box.hook.stop(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    assert.equal(box.hook.state, "idle");
    assert.deepEqual(commits, ["MediaRecorder Safari fallback"]);
  } finally {
    fakeAudioCtxInitialState = "running";
    fakeAudioCtxStuckSuspended = false;
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test("ComposerActions renders Mic as synced Mute/Unmute toggle while Voice Mode is active instead of killing the call", async () => {
  const counts = { toggleMute: 0, stopVoice: 0 };
  const onToggleMute = () => { counts.toggleMute += 1; };
  const onStopVoice = () => { counts.stopVoice += 1; };

  function Harness({ muted, pausedAway = false, toggleMute, stopVoice }: {
    muted: boolean;
    pausedAway?: boolean;
    toggleMute: () => void;
    stopVoice: () => void;
  }) {
    const [val, setVal] = useState("");
    const ref = useRef<HTMLTextAreaElement | null>(null);
    const dictation = useComposerDictation({ textareaRef: ref, setValue: setVal, threadId: "t-voice" });
    const fakeVoice = {
      available: true,
      active: true,
      pausedAway,
      state: "listening",
      muted,
      error: null,
      toggleMute,
      stop: stopVoice,
      start: async () => {},
    } as unknown as Parameters<typeof ComposerActions>[0]["voice"];

    return React.createElement(
      "div",
      null,
      React.createElement("textarea", { ref, value: val, onChange: () => {} }),
      React.createElement(ComposerActions, {
        dictation,
        voice: fakeVoice,
        hasContent: false,
        onSend: () => {},
      }),
    );
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    await act(async () => { root.render(React.createElement(Harness, { muted: false, toggleMute: onToggleMute, stopVoice: onStopVoice })); });
    const muteBtn = host.querySelector('button[aria-label="Mute microphone"]') as HTMLButtonElement | null;
    assert.ok(muteBtn);
    await act(async () => { muteBtn.click(); });
    assert.equal(counts.toggleMute, 1);
    assert.equal(counts.stopVoice, 0);

    await act(async () => { root.render(React.createElement(Harness, { muted: true, toggleMute: onToggleMute, stopVoice: onStopVoice })); });
    assert.ok(host.querySelector('button[aria-label="Unmute microphone"]'));

    // Voice paused away in another thread still shows Dictate here
    await act(async () => { root.render(React.createElement(Harness, { muted: false, pausedAway: true, toggleMute: onToggleMute, stopVoice: onStopVoice })); });
    assert.ok(host.querySelector('button[aria-label="Dictate"]'));
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test("useComposerDictation in React.StrictMode (R1 #1, #2, #3, #7, #8, #9): live streaming, error preserves words, focus/caret preserved, multi-clause Cancel reverts all, and thread switch cancels", async () => {
  const fakeW = makeFakeWorklet();
  const box = {
    fakeA: null as unknown as ReturnType<typeof makeFakeAdapter>,
    latestVal: "",
    setVal: null as unknown as React.Dispatch<React.SetStateAction<string>>,
  };

  function Harness({ threadId }: { threadId: string }) {
    const [val, setVal] = useState("Draft:");
    useEffect(() => {
      box.latestVal = val;
      box.setVal = setVal;
    }, [val]);
    const ref = useRef<HTMLTextAreaElement | null>(null);
    const dictation = useComposerDictation({
      textareaRef: ref,
      setValue: setVal,
      threadId,
      dictationOptions: {
        attachWorklet: async () => fakeW.worklet,
        createStreamingAdapter: (cb) => {
          box.fakeA = makeFakeAdapter(cb);
          return box.fakeA.adapter;
        },
      },
    });
    return React.createElement(
      "div",
      null,
      React.createElement("input", { id: "other-field", type: "text" }),
      React.createElement("textarea", {
        ref,
        value: val,
        onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => setVal(e.target.value),
      }),
      React.createElement(ComposerActions, {
        dictation,
        hasContent: Boolean(val.trim()),
        onSend: () => {},
      }),
    );
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    // R1 #8: Wrap in StrictMode so React double-invokes every state updater
    await act(async () => { root.render(React.createElement(StrictMode, null, React.createElement(Harness, { threadId: "t-1" }))); });
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    const otherField = host.querySelector("#other-field") as HTMLInputElement;
    textarea.focus();
    textarea.setSelectionRange(6, 6);

    // Start live dictation
    await act(async () => { (host.querySelector('button[aria-label="Dictate"]') as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    // Stream live words under StrictMode
    await act(async () => { box.fakeA.emitItemInterim("item_a", "clause one"); });
    assert.equal(box.latestVal, "Draft: clause one", "StrictMode streams live text cleanly");

    // R1 #2: Move focus to another input; Pause commits clause 1 WITHOUT stealing focus back to textarea
    otherField.focus();
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    await act(async () => { (host.querySelector('button[aria-label="Pause dictation"]') as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 240)); });
    await act(async () => { box.fakeA.resolveCommit(1, "Clause one."); });
    assert.equal(box.latestVal, "Draft: Clause one.");
    assert.equal(document.activeElement, otherField, "clause commit must not steal focus from another input");

    // Resume for clause 2, stream live words, then Cancel -> R1 #3 reverts BOTH clause 2 AND clause 1!
    await act(async () => { (host.querySelector('button[aria-label="Resume dictation"]') as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => { box.fakeA.emitItemInterim("item_b", "clause two"); });
    assert.equal(box.latestVal, "Draft: Clause one. clause two");

    await act(async () => { (host.querySelector('button[aria-label="Cancel dictation"]') as HTMLButtonElement).click(); });
    assert.equal(box.latestVal, "Draft:", "Cancel reverts entire unedited multi-clause dictation session");

    // R1 #1: Transcription error keeps already-visible live words in textarea
    textarea.focus();
    textarea.setSelectionRange(6, 6);
    await act(async () => { (host.querySelector('button[aria-label="Dictate"]') as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => { box.fakeA.emitItemInterim("item_err", "important words here"); });
    assert.equal(box.latestVal, "Draft: important words here");

    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    await act(async () => { (host.querySelector('button[aria-label="Done dictating"]') as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 240)); });
    const errSlot = box.fakeA.committedInputs[box.fakeA.committedInputs.length - 1]!.slotId;
    await act(async () => { box.fakeA.rejectCommit(errSlot, "502 upstream failed"); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    assert.equal(box.latestVal, "Draft: important words here", "failed transcription must NOT delete already-visible words");

    // R1 #7: Switching threadId cancels active dictation cleanly
    await act(async () => { (host.querySelector('button[aria-label="Dictate"]') as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    const disconnectsBeforeSwitch = box.fakeA.getDisconnectCount();
    await act(async () => { root.render(React.createElement(StrictMode, null, React.createElement(Harness, { threadId: "t-2" }))); });
    assert.equal(box.fakeA.getDisconnectCount(), disconnectsBeforeSwitch + 1, "thread switch cancels dictation and disconnects WebRTC");
    assert.ok(host.querySelector('button[aria-label="Dictate"]'), "controls return to idle after thread switch");
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test("R2 Blocker C (#9): mid-span edits, repeated 2nd edits, and revised final prefixes never scramble, duplicate, or drop trailing words", () => {
  // 1. Mid-span edit: user changes "auth" -> "login" while caret stays mid-span (before " bug")
  const s1 = dictMod.applyLiveDictationInterim("fix ", null, "the auth bug", 4, 4);
  assert.equal(s1.value, "fix the auth bug");
  const editedMid = "fix the login bug";
  // Caret is mid-span at index 13 ("fix the login| bug"), NOT at end!
  const s2 = dictMod.applyLiveDictationInterim(editedMid, s1.span, "the auth bug and deploy it", 13, 13);
  assert.equal(s2.value, "fix the login bug and deploy it", "continuation lands at span end, not mid-span caret");

  // 2. Repeated (2nd) edit inside the continuation span: user changes "deploy" -> "ship"
  const editedTwice = "fix the login bug and ship it";
  const s3 = dictMod.applyLiveDictationInterim(editedTwice, s2.span, "the auth bug and deploy it today", 26, 26);
  assert.equal(s3.value, "fix the login bug and ship it today", "2nd edit updates base text so nothing duplicates");

  // 3. Final transcript revises an earlier word ("auth" -> "authentication") while adding a final word
  const c1 = dictMod.commitLiveDictationSpan(s3.value, s3.span, "The authentication bug and deploy it today please.", 35, 35);
  assert.equal(c1.value, "fix the login bug and ship it today please.", "revised prefix preserves trailing words");
});

test("R2 Blocker A (#5): mid-utterance drop beyond ring budget finishes via full local WAV instead of reopening WebRTC with clipped audio", async () => {
  fakeMicByteValue = 128;
  const fakeW = makeFakeWorklet();
  fakeW.worklet.ringCapacityMs = 300; // 150ms effective budget after safety margin
  const wavUploads: number[] = [];
  const commits: Array<{ slotId: number; text: string }> = [];
  const box = {
    hook: null as unknown as ReturnType<typeof useDictation>,
    fakeA: null as unknown as ReturnType<typeof makeFakeAdapter>,
  };

  function Harness() {
    const h = useDictation(
      { onSegmentCommit: (slotId, text) => commits.push({ slotId, text }) },
      {
        attachWorklet: async () => fakeW.worklet,
        createStreamingAdapter: (cb) => {
          box.fakeA = makeFakeAdapter(cb);
          return box.fakeA.adapter;
        },
        fetchImpl: (async () => {
          wavUploads.push(1);
          return Response.json({ text: "One two three four five six seven." });
        }) as typeof fetch,
        vadConfig: { speechThreshold: 0.02, minSpeechMs: 40, silenceCommitMs: 5_000 },
      },
    );
    useEffect(() => { box.hook = h; });
    return null;
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    await act(async () => { root.render(React.createElement(Harness)); });
    await act(async () => { await box.hook.start(); });
    // Start speaking past ring budget (>150ms), then drop WebRTC mid-speech
    fakeMicByteValue = 180;
    await act(async () => { await new Promise((r) => setTimeout(r, 220)); });
    const opensBeforeDrop = fakeW.openCalls.length;
    await act(async () => { box.fakeA.simulateDrop(); });
    // Keep speaking after drop -> must NOT reopen WebRTC gate mid-utterance
    await act(async () => { await new Promise((r) => setTimeout(r, 150)); });
    fakeMicByteValue = 128;
    assert.equal(fakeW.openCalls.length, opensBeforeDrop, "never reopens WebRTC mid-utterance after drop");

    // Done finishes the full utterance cleanly from local WAV
    await act(async () => { box.hook.stop(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
    assert.equal(wavUploads.length, 1);
    assert.deepEqual(commits, [{ slotId: 1, text: "One two three four five six seven." }]);
  } finally {
    fakeMicByteValue = 128;
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test("R2 Blocker B (#7) & unfocused placement: hash/thread switch never overwrites another chat's saved draft, and unfocused follow-up clauses stay in place", async () => {
  const fakeW = makeFakeWorklet();
  const drafts = new Map<string, string>([
    ["chat-a", "AAA ZZZ"],
    ["chat-b", "B's own important draft"],
  ]);
  const box = {
    fakeA: null as unknown as ReturnType<typeof makeFakeAdapter>,
    activeThread: "chat-a",
    prependNote: () => {},
  };

  function Harness({ threadId }: { threadId: string }) {
    const [val, setVal] = useState(drafts.get(threadId) ?? "");
    const activeRef = useRef(threadId);
    useEffect(() => {
      activeRef.current = threadId;
      box.activeThread = threadId;
      setVal(drafts.get(threadId) ?? "");
    }, [threadId]);

    const updateComposer = (updater: (cur: string) => string) => {
      setVal((cur) => {
        const next = updater(cur);
        drafts.set(activeRef.current, next);
        return next;
      });
    };
    useEffect(() => {
      box.prependNote = () => updateComposer((cur) => "Note: " + cur);
    });

    const ref = useRef<HTMLTextAreaElement | null>(null);
    const dictation = useComposerDictation({
      textareaRef: ref,
      setValue: updateComposer,
      threadId,
      dictationOptions: {
        attachWorklet: async () => fakeW.worklet,
        createStreamingAdapter: (cb) => {
          box.fakeA = makeFakeAdapter(cb);
          return box.fakeA.adapter;
        },
      },
    });
    return React.createElement(
      "div",
      null,
      React.createElement("input", { id: "blur-target", type: "text" }),
      React.createElement("textarea", { ref, value: val, onChange: () => {} }),
      React.createElement(ComposerActions, {
        dictation,
        hasContent: Boolean(val.trim()),
        onSend: () => {},
      }),
    );
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    await act(async () => { root.render(React.createElement(Harness, { threadId: "chat-a" })); });
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    const blurTarget = host.querySelector("#blur-target") as HTMLInputElement;
    textarea.focus();
    textarea.setSelectionRange(4, 4); // "AAA |ZZZ"

    await act(async () => { (host.querySelector('button[aria-label="Dictate"]') as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => { box.fakeA.emitItemInterim("i1", "first"); });
    assert.equal(drafts.get("chat-a"), "AAA first ZZZ");

    // Pause commits clause 1, prepend "Note: " at the front, blur textarea, and resume for clause 2:
    // R3 GO condition -> must reconcile committed span shift and insert right after "First.", NOT splitting "First."!
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    await act(async () => { (host.querySelector('button[aria-label="Pause dictation"]') as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 240)); });
    await act(async () => { box.fakeA.resolveCommit(1, "First."); });
    assert.equal(drafts.get("chat-a"), "AAA First. ZZZ");

    // Prepend "Note: " before "AAA First. ZZZ", shifting "First." by +6 chars, then blur textarea.
    await act(async () => { box.prependNote(); });
    assert.equal(drafts.get("chat-a"), "Note: AAA First. ZZZ");

    blurTarget.focus();
    await act(async () => { (host.querySelector('button[aria-label="Resume dictation"]') as HTMLButtonElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => { box.fakeA.emitItemInterim("i2", "second clause"); });
    assert.equal(drafts.get("chat-a"), "Note: AAA First. second clause ZZZ", "unfocused clause 2 tracks shifted committed span after front edit");

    // Now simulate hash/back-forward switch to chat-b while dictating -> chat-b's saved draft must remain untouched!
    await act(async () => { root.render(React.createElement(Harness, { threadId: "chat-b" })); });
    assert.equal(drafts.get("chat-b"), "B's own important draft", "thread switch must never overwrite the target chat's draft");
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});
