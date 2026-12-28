// Unit tests for mode-agnostic OpenAI Realtime WebRTC transport (lib/webrtc-realtime.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type * as WebRtcModule from "../lib/webrtc-realtime";

const webrtc: typeof WebRtcModule = await import("../lib/webrtc-realtime" + ".ts");

const OFFER_SDP = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const ANSWER_SDP = "v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

class MockDataChannel {
  label: string;
  readyState: RTCDataChannelState = "connecting";
  onopen: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];
  closed = false;

  constructor(label: string) {
    this.label = label;
  }

  open() {
    this.readyState = "open";
    this.onopen?.();
  }

  emitMessage(data: string) {
    this.onmessage?.({ data } as MessageEvent);
  }

  send(data: string) {
    if (this.readyState !== "open") throw new Error("DataChannel not open");
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = "closed";
  }
}

class MockPeerConnection {
  static instances: MockPeerConnection[] = [];
  static iceGatheringBehavior: "immediate" | "async" | "stall" = "immediate";
  static autoOpenDc = true;

  iceGatheringState: RTCIceGatheringState = "new";
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  ontrack: ((e: RTCTrackEvent) => void) | null = null;

  private listeners = new Map<string, Set<(e: Event) => void>>();
  transceiverArgs: Array<{ trackOrKind: unknown; init?: RTCRtpTransceiverInit }> = [];
  replacedTracks: Array<MediaStreamTrack | null> = [];
  dc: MockDataChannel | null = null;
  closed = false;

  constructor() {
    MockPeerConnection.instances.push(this);
  }

  addEventListener(type: string, fn: (e: Event) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (e: Event) => void) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Event = {} as Event) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event);
    }
  }

  addTransceiver(trackOrKind: unknown, init?: RTCRtpTransceiverInit) {
    this.transceiverArgs.push({ trackOrKind, init });
    return {
      sender: {
        replaceTrack: async (t: MediaStreamTrack | null) => {
          this.replacedTracks.push(t);
        },
      },
    };
  }

  createDataChannel(label: string) {
    this.dc = new MockDataChannel(label);
    return this.dc;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: OFFER_SDP };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
    if (MockPeerConnection.iceGatheringBehavior === "immediate") {
      this.iceGatheringState = "complete";
    } else if (MockPeerConnection.iceGatheringBehavior === "async") {
      this.iceGatheringState = "gathering";
      setTimeout(() => {
        this.iceGatheringState = "complete";
        this.dispatch("icegatheringstatechange");
      }, 15);
    } else {
      this.iceGatheringState = "gathering";
    }
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
    if (MockPeerConnection.autoOpenDc && this.dc) {
      queueMicrotask(() => {
        this.connectionState = "connected";
        this.iceConnectionState = "connected";
        this.dc?.open();
        this.onconnectionstatechange?.();
      });
    }
  }

  close() {
    this.closed = true;
    this.connectionState = "closed";
  }
}

test("connectRealtimeWebRtc completes SDP exchange, dispatches JSON events, gates via replaceTrack, and closes cleanly", async () => {
  MockPeerConnection.instances = [];
  MockPeerConnection.iceGatheringBehavior = "async";
  MockPeerConnection.autoOpenDc = true;

  const events: Array<Record<string, unknown>> = [];
  const states: WebRtcModule.RealtimeWebRtcState[] = [];
  let exchangedOffer = "";

  const client = await webrtc.connectRealtimeWebRtc({
    PeerConnectionCtor: MockPeerConnection as unknown as typeof RTCPeerConnection,
    track: null,
    audioDirection: "sendonly",
    sdpExchange: async (offerSdp) => {
      exchangedOffer = offerSdp;
      return { sdp: ANSWER_SDP, callId: "rtc_test_1", maxDurationMs: 900_000 };
    },
    onEvent: (ev) => events.push(ev),
    onStateChange: (s) => states.push(s),
  });

  const pc = MockPeerConnection.instances[0];
  assert.ok(pc);
  assert.equal(exchangedOffer, OFFER_SDP);
  assert.equal(pc.remoteDescription?.sdp, ANSWER_SDP);
  assert.equal(pc.dc?.label, webrtc.REALTIME_DATA_CHANNEL_LABEL);
  assert.equal(pc.transceiverArgs[0].trackOrKind, "audio");
  assert.equal(pc.transceiverArgs[0].init?.direction, "sendonly");
  assert.equal(client.getState(), "connected");
  assert.equal(client.callId, "rtc_test_1");
  assert.equal(client.maxDurationMs, 900_000);

  // setTrack(track) and setTrack(null) route directly to RTCRtpSender.replaceTrack
  const fakeTrack = { id: "delay-track-1", kind: "audio" } as unknown as MediaStreamTrack;
  await client.setTrack(fakeTrack);
  await client.setTrack(null);
  assert.deepEqual(pc.replacedTracks, [fakeTrack, null]);

  // send() serializes JSON over open oai-events data channel
  assert.equal(client.send({ type: "input_audio_buffer.commit" }), true);
  assert.deepEqual(pc.dc?.sent, [JSON.stringify({ type: "input_audio_buffer.commit" })]);

  // Inbound JSON events dispatch to onEvent; malformed frames are safely ignored
  pc.dc?.emitMessage(JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "hi" }));
  pc.dc?.emitMessage("{not-json");
  assert.deepEqual(events, [{ type: "conversation.item.input_audio_transcription.delta", delta: "hi" }]);

  // close() tears down DC + PC and is idempotent
  client.close();
  client.close();
  assert.equal(client.getState(), "closed");
  assert.equal(pc.closed, true);
  assert.equal(pc.dc?.closed, true);
  assert.equal(client.send({ type: "input_audio_buffer.clear" }), false);
  assert.ok(states.includes("connected"));
  assert.equal(states[states.length - 1], "closed");
});

test("connectRealtimeWebRtc bounds ICE gathering timeout so trickling never stalls SDP exchange", async () => {
  MockPeerConnection.instances = [];
  MockPeerConnection.iceGatheringBehavior = "stall";
  MockPeerConnection.autoOpenDc = true;

  const startedAt = Date.now();
  const client = await webrtc.connectRealtimeWebRtc({
    PeerConnectionCtor: MockPeerConnection as unknown as typeof RTCPeerConnection,
    iceGatherTimeoutMs: 40,
    sdpExchange: async () => ({ sdp: ANSWER_SDP, callId: "rtc_ice_timeout" }),
  });

  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 30 && elapsed < 1000, `expected bounded ICE wait around 40ms, took ${elapsed}ms`);
  assert.equal(client.getState(), "connected");
  client.close();
});

test("connectRealtimeWebRtc cleans up peer connection when sdpExchange fails or peer disconnects", async () => {
  MockPeerConnection.instances = [];
  MockPeerConnection.iceGatheringBehavior = "immediate";
  MockPeerConnection.autoOpenDc = true;

  await assert.rejects(
    webrtc.connectRealtimeWebRtc({
      PeerConnectionCtor: MockPeerConnection as unknown as typeof RTCPeerConnection,
      sdpExchange: async () => {
        throw new Error("HTTP 502");
      },
    }),
    /HTTP 502/,
  );
  assert.equal(MockPeerConnection.instances[0].closed, true, "failed connect must close leaked PC");

  // Runtime disconnect propagates state change cleanly
  MockPeerConnection.instances = [];
  const states: WebRtcModule.RealtimeWebRtcState[] = [];
  const client = await webrtc.connectRealtimeWebRtc({
    PeerConnectionCtor: MockPeerConnection as unknown as typeof RTCPeerConnection,
    sdpExchange: async () => ({ sdp: ANSWER_SDP, callId: "rtc_drop" }),
    onStateChange: (s) => states.push(s),
  });
  const pc = MockPeerConnection.instances[0];
  pc.connectionState = "failed";
  pc.onconnectionstatechange?.();
  assert.equal(client.getState(), "failed");
  assert.equal(states[states.length - 1], "failed");
  client.close();
});

test("connectRealtimeWebRtc supports sendrecv bidirectional audio and invokes onRemoteTrack(track, stream, event)", async () => {
  MockPeerConnection.instances = [];
  MockPeerConnection.iceGatheringBehavior = "immediate";
  MockPeerConnection.autoOpenDc = true;

  const micTrack = { id: "mic-1", kind: "audio" } as unknown as MediaStreamTrack;
  const remoteTrack = { id: "remote-1", kind: "audio" } as unknown as MediaStreamTrack;
  const remoteStream = { id: "stream-1" } as unknown as MediaStream;
  const received: Array<{ track: MediaStreamTrack; stream: MediaStream | null }> = [];

  const client = await webrtc.connectRealtimeWebRtc({
    PeerConnectionCtor: MockPeerConnection as unknown as typeof RTCPeerConnection,
    track: micTrack,
    audioDirection: "sendrecv",
    sdpExchange: async () => ({ sdp: ANSWER_SDP, callId: "rtc_live_bi" }),
    onRemoteTrack: (track, stream) => {
      received.push({ track, stream });
    },
  });

  const pc = MockPeerConnection.instances[0];
  assert.equal(pc.transceiverArgs[0].trackOrKind, micTrack);
  assert.equal(pc.transceiverArgs[0].init?.direction, "sendrecv");

  // Emit remote audio track with stream
  pc.ontrack?.({ track: remoteTrack, streams: [remoteStream] } as unknown as RTCTrackEvent);
  assert.equal(received.length, 1);
  assert.equal(received[0].track, remoteTrack);
  assert.equal(received[0].stream, remoteStream);

  client.close();
  // After close, ontrack is detached so late tracks cannot fire
  assert.equal(pc.ontrack, null);
});
