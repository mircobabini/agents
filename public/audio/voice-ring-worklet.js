// AudioWorklet processor that:
// 1. Batches mono microphone PCM into 1024-sample Float32 chunks and transfers them to
//    the main thread for continuous pre-roll WAV buffering (M1 safety net + batch engine).
// 2. Acts as a gated pre-roll delay-line playback node feeding a MediaStreamAudioDestinationNode
//    for WebRTC live streaming: outputs silence when closed, plays from `now - preRollMs`
//    (or resumes seamlessly from `_consumedAt` on max-segment rollover) when open, and drains
//    exact voiced buffered samples (trimming dead cadence silence beyond `trimTrailingMs`)
//    before posting `{ type: "gate-drained", drainId, samplesEmitted, durationMs }`.

class VoiceRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._chunkSize = 1024;
    this._buffer = new Float32Array(this._chunkSize);
    this._offset = 0;

    // Native-rate circular delay line (2.5s capacity comfortably holds 1.5s pre-roll + settle headroom).
    this._sampleRate = typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : 48000;
    this._delayCap = Math.max(512, Math.ceil(this._sampleRate * 2.5));
    this._delayRing = new Float32Array(this._delayCap);
    this._writeTotal = 0;
    this._ringFilled = 0;
    this._consumedAt = 0;

    this._gateMode = "closed"; // "closed" | "open" | "draining"
    this._readTotal = 0;
    this._drainTarget = 0;
    this._drainAdvanceWatermarkTo = 0;
    this._emittedInGate = 0;
    this._activeDrainId = null;
    this._paused = false;

    this.port.onmessage = (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "set-paused") {
        const paused = Boolean(msg.paused);
        this._paused = paused;
        if (paused) {
          this._cancelDrainIfActive();
          this._gateMode = "closed";
          this._ringFilled = 0;
          this._consumedAt = this._writeTotal;
          this._emittedInGate = 0;
        }
        return;
      }

      if (msg.type === "gate-open") {
        if (this._paused || this._gateMode === "open") return;
        this._cancelDrainIfActive();
        const maxSafePreRoll = Math.max(0, this._delayCap - 256);
        const oldestAvailable = this._writeTotal - Math.min(this._ringFilled, maxSafePreRoll);
        if (msg.resumeFromWatermark) {
          // Resume exactly where the previous drain stopped so max-segment rollovers skip 0 samples (M3).
          this._readTotal = Math.max(oldestAvailable, Math.min(this._writeTotal, this._consumedAt));
        } else {
          const preRollMs = typeof msg.preRollMs === "number" && msg.preRollMs > 0 ? msg.preRollMs : 0;
          const requestedSamples = Math.round((this._sampleRate * preRollMs) / 1000);
          const unconsumed = Math.max(0, this._writeTotal - this._consumedAt);
          const clampedPreRoll = Math.min(requestedSamples, this._ringFilled, unconsumed, maxSafePreRoll);
          this._readTotal = this._writeTotal - clampedPreRoll;
        }
        this._gateMode = "open";
        this._emittedInGate = 0;
        this._activeDrainId = null;
        return;
      }

      if (msg.type === "gate-drain") {
        const drainId = msg.drainId;
        if (this._gateMode === "closed" || this._paused) {
          this.port.postMessage({
            type: "gate-drained",
            drainId,
            samplesEmitted: 0,
            durationMs: 0,
          });
          return;
        }
        if (this._gateMode === "draining") {
          this._cancelDrainIfActive();
        }
        const trimTrailingMs =
          typeof msg.trimTrailingMs === "number" && msg.trimTrailingMs > 0 ? msg.trimTrailingMs : 0;
        const trimSamples = Math.round((this._sampleRate * trimTrailingMs) / 1000);
        // Stop draining at lastVoicedSample + pad (clamped to [readTotal, writeTotal]) to avoid draining dead silence (M4).
        const desiredTarget = this._writeTotal - trimSamples;
        this._drainTarget = Math.max(this._readTotal, Math.min(this._writeTotal, desiredTarget));
        // When skipping trailing pause silence, advance watermark past that silence; during continuous rollover keep exact drainTarget.
        this._drainAdvanceWatermarkTo = trimSamples > 0 ? this._writeTotal : this._drainTarget;
        this._activeDrainId = drainId;
        if (this._readTotal >= this._drainTarget) {
          this._finishDrain();
        } else {
          this._gateMode = "draining";
        }
        return;
      }

      if (msg.type === "gate-close") {
        this._cancelDrainIfActive();
        this._gateMode = "closed";
        this._emittedInGate = 0;
        if (msg.clearRing) {
          this._ringFilled = 0;
          this._consumedAt = this._writeTotal;
        } else if (msg.advanceWatermark) {
          this._consumedAt = Math.max(this._consumedAt, this._writeTotal);
        }
      }
    };
  }

  _cancelDrainIfActive() {
    if (this._activeDrainId === null) return;
    const drainId = this._activeDrainId;
    const emitted = this._emittedInGate;
    this._activeDrainId = null;
    this._emittedInGate = 0;
    this.port.postMessage({
      type: "gate-drained",
      drainId,
      samplesEmitted: emitted,
      durationMs: (emitted / this._sampleRate) * 1000,
      cancelled: true,
    });
  }

  _finishDrain() {
    const drainId = this._activeDrainId;
    const emitted = this._emittedInGate;
    this._consumedAt = Math.max(this._consumedAt, this._drainAdvanceWatermarkTo);
    this._gateMode = "closed";
    this._activeDrainId = null;
    this._emittedInGate = 0;
    if (drainId !== null) {
      this.port.postMessage({
        type: "gate-drained",
        drainId,
        samplesEmitted: emitted,
        durationMs: (emitted / this._sampleRate) * 1000,
      });
    }
  }

  _writeToDelayRing(channel) {
    const n = channel.length;
    const cap = this._delayCap;
    if (n >= cap) {
      this._delayRing.set(channel.subarray(n - cap), 0);
      this._writeTotal += n;
      this._ringFilled = cap;
      return;
    }
    const start = this._writeTotal % cap;
    const first = Math.min(n, cap - start);
    this._delayRing.set(channel.subarray(0, first), start);
    const second = n - first;
    if (second > 0) {
      this._delayRing.set(channel.subarray(first), 0);
    }
    this._writeTotal += n;
    this._ringFilled = Math.min(cap, this._ringFilled + n);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const channel = input && input.length > 0 ? input[0] : null;
    const out = outputs && outputs.length > 0 ? outputs[0] : null;
    const outChannel = out && out.length > 0 ? out[0] : null;

    if (!channel || channel.length === 0) {
      if (outChannel) outChannel.fill(0);
      return true;
    }

    // 1. Batch PCM for main-thread VoicePcmCapture (M1 WAV pre-roll & safety net).
    let idx = 0;
    while (idx < channel.length) {
      const remaining = this._chunkSize - this._offset;
      const toCopy = Math.min(remaining, channel.length - idx);
      this._buffer.set(channel.subarray(idx, idx + toCopy), this._offset);
      this._offset += toCopy;
      idx += toCopy;

      if (this._offset >= this._chunkSize) {
        const chunk = this._buffer;
        this.port.postMessage(chunk, [chunk.buffer]);
        this._buffer = new Float32Array(this._chunkSize);
        this._offset = 0;
      }
    }

    // 2. Append native-rate PCM to delay line (stays warm even while draining or closed).
    if (!this._paused) {
      this._writeToDelayRing(channel);
    }

    // 3. Emit gated delay-line audio (or silence when closed/paused).
    if (!outChannel) return true;

    if (this._paused || this._gateMode === "closed") {
      outChannel.fill(0);
      return true;
    }

    const cap = this._delayCap;
    if (this._gateMode === "open") {
      const available = Math.max(0, this._writeTotal - this._readTotal);
      const toEmit = Math.min(outChannel.length, available);
      for (let i = 0; i < toEmit; i++) {
        outChannel[i] = this._delayRing[(this._readTotal + i) % cap];
      }
      if (toEmit < outChannel.length) {
        outChannel.fill(0, toEmit);
      }
      this._readTotal += toEmit;
      this._emittedInGate += toEmit;
      return true;
    }

    if (this._gateMode === "draining") {
      const remaining = Math.max(0, this._drainTarget - this._readTotal);
      const toEmit = Math.min(outChannel.length, remaining);
      for (let i = 0; i < toEmit; i++) {
        outChannel[i] = this._delayRing[(this._readTotal + i) % cap];
      }
      if (toEmit < outChannel.length) {
        outChannel.fill(0, toEmit);
      }
      this._readTotal += toEmit;
      this._emittedInGate += toEmit;
      if (this._readTotal >= this._drainTarget) {
        this._finishDrain();
      }
    }

    return true;
  }
}

registerProcessor("voice-ring-processor", VoiceRingProcessor);
