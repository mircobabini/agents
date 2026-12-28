import { createHash } from "node:crypto";

import { buildSessionReply, buildSessionStatus } from "./presentation.mjs";

const DEFAULT_INTERVAL_MS = 2000;

/** Polls native public output into the durable Slack outbox. Native adapters
 * must omit thoughts, drafts, tool arguments and raw tool output.
 */
export class SessionOutputPump {
  constructor({
    bindingStore,
    outputStore,
    native,
    ioFactory,
    humanName,
    postCommentary = false,
    pollIntervalMs = DEFAULT_INTERVAL_MS,
    logger = console,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  } = {}) {
    if (!bindingStore?.listActive || !bindingStore?.assertRevision || !bindingStore?.exit) throw new TypeError("bindingStore is required");
    if (!outputStore?.getCursor || !outputStore?.enqueueBatchAndAdvance || !outputStore?.claimNext) throw new TypeError("outputStore is required");
    if (!native?.readOutput || !native?.bootstrap) throw new TypeError("native.readOutput and native.bootstrap are required");
    if (typeof ioFactory !== "function") throw new TypeError("ioFactory is required");
    if (typeof humanName !== "string" || !humanName.trim()) throw new TypeError("humanName is required");
    if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 100) throw new TypeError("pollIntervalMs must be at least 100ms");
    this.bindingStore = bindingStore;
    this.outputStore = outputStore;
    this.native = native;
    this.ioFactory = ioFactory;
    this.humanName = humanName.trim();
    this.postCommentary = postCommentary === true;
    this.pollIntervalMs = pollIntervalMs;
    this.logger = logger;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.inflight = new Map();
    this.timer = null;
    this.stopping = false;
  }

  start() {
    if (this.timer) return this;
    this.stopping = false;
    this.timer = this.setIntervalFn(() => void this.pollNow(), this.pollIntervalMs);
    void this.pollNow();
    return this;
  }

  async stop() {
    this.stopping = true;
    if (this.timer) this.clearIntervalFn(this.timer);
    this.timer = null;
    await Promise.allSettled([...this.inflight.values()]);
  }

  async pollNow() {
    if (this.stopping) return;
    let bindings;
    try { bindings = this.bindingStore.listActive({ limit: 100 }); }
    catch (error) { this.#log("failed to list active session bindings", error); return; }
    const started = [];
    for (const binding of bindings) {
      const key = `${binding.id}:${binding.revision}`;
      if (this.inflight.has(key)) continue;
      const task = this.#pollBinding(binding).catch((error) => this.#log("session output poll failed", error, binding))
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, task);
      started.push(task);
    }
    await Promise.allSettled(started);
  }

  async #pollBinding(binding) {
    this.bindingStore.assertRevision({ bindingId: binding.id, revision: binding.revision });
    let expectedCursor = this.outputStore.getCursor({ native: binding.native });
    if (expectedCursor === null) {
      const bootstrapCursor = await this.native.bootstrap(binding.native);
      if (bootstrapCursor === null || bootstrapCursor === undefined) {
        throw new TypeError("native.bootstrap returned an invalid cursor");
      }
      this.outputStore.enqueueBatchAndAdvance({
        native: binding.native,
        expectedCursor: null,
        cursor: bootstrapCursor,
        events: [],
        bindingId: binding.id,
        bindingRevision: binding.revision,
      });
      return;
    }
    const priorReset = this.outputStore.getDeliveryByNativeEvent({ bindingId: binding.id,
      bindingRevision: binding.revision, nativeEventId: resetEventId(binding) });
    if (priorReset) {
      await this.#finishReset(binding, priorReset.event.snapshot ?? {});
      return;
    }
    const poll = await this.native.readOutput({ native: binding.native, cursor: expectedCursor });
    if (!poll || !Array.isArray(poll.events) || !("cursor" in poll)) throw new TypeError("native.readOutput returned an invalid poll");

    if (poll.reset) {
      await this.#recordReset(binding, expectedCursor, poll);
      return;
    }

    const normalized = this.#normalizePoll(binding, poll.events, poll.snapshot ?? {});
    const initialStatus = this.#prepareInitialStatus(binding, poll.snapshot ?? {}, poll.alive);
    if (initialStatus) normalized.deliveries.push(initialStatus);
    this.outputStore.enqueueBatchAndAdvance({
      native: binding.native,
      expectedCursor,
      cursor: poll.cursor,
      events: normalized.deliveries,
      provisionalUpdates: normalized.provisionals,
      bindingId: binding.id,
      bindingRevision: binding.revision,
    });

    const io = await this.ioFactory(binding);
    try { await this.#updateStatus(binding, io, poll.snapshot ?? {}, poll.alive); }
    catch (error) { this.#log("session status update failed", error, binding); }
    await this.#drain(binding, io);
    if (poll.alive === false) {
      this.bindingStore.exit({ bindingId: binding.id, revision: binding.revision, reason: "native_exit" });
    }
  }

  async #recordReset(binding, expectedCursor, poll) {
    // A reset means the adapter can no longer prove continuity with the
    // persisted cursor. Ignore every returned event: some adapters return an
    // empty batch, while others may expose their retained history here.
    const snapshot = jsonSafeSnapshot({ ...(poll.snapshot ?? {}), state: "disconnected" });
    const notice = buildSessionReply(
      "Native session output changed unexpectedly. The bridge was detached to prevent replay. Use !session list, then load the session again.",
      snapshot,
    )[0];
    const events = [{ nativeEventId: resetEventId(binding),
      event: { kind: "message", message: notice, snapshot } }];
    const initialStatus = this.#prepareInitialStatus(binding, snapshot, false);
    if (initialStatus) events.push(initialStatus);
    this.outputStore.enqueueBatchAndAdvance({
      native: binding.native,
      expectedCursor,
      cursor: poll.cursor,
      events,
      provisionalUpdates: [],
      bindingId: binding.id,
      bindingRevision: binding.revision,
    });
    await this.#finishReset(binding, snapshot);
  }

  async #finishReset(binding, snapshot) {
    let io;
    try {
      io = await this.ioFactory(binding);
      await this.#drain(binding, io);
    } catch (error) {
      // Keep the binding fenced and active while the reset notice is still
      // pending. The durable reset row makes the next tick retry delivery
      // without reading from the new native epoch.
      this.#log("session reset notice delivery failed", error, binding);
      return;
    }
    try { await this.#updateStatus(binding, io, snapshot, false); }
    catch (error) { this.#log("session disconnected status update failed", error, binding); }
    this.bindingStore.exit({ bindingId: binding.id, revision: binding.revision, reason: "native_output_reset" });
  }

  #prepareInitialStatus(binding, snapshot, alive) {
    const status = this.outputStore.getStatusMessage({ bindingId: binding.id, bindingRevision: binding.revision });
    if (status) return null;
    const nativeEventId = initialStatusEventId(binding);
    const prior = this.outputStore.getDeliveryByNativeEvent({ bindingId: binding.id,
      bindingRevision: binding.revision, nativeEventId });
    if (prior) {
      if (prior.state === "posted" && prior.slackMessageTs) {
        this.outputStore.setStatusMessage({ bindingId: binding.id, bindingRevision: binding.revision,
          slackMessageTs: prior.slackMessageTs, fingerprint: prior.event.fingerprint });
      }
      return null;
    }
    const safeSnapshot = alive === false ? { ...snapshot, state: "disconnected" } : snapshot;
    return { nativeEventId, event: { kind: "status_create", message: buildSessionStatus(safeSnapshot),
      fingerprint: statusFingerprint(safeSnapshot) } };
  }

  #normalizePoll(binding, events, snapshot) {
    const provisional = new Map();
    const changed = new Set();
    const deleted = new Set();
    const deliveries = [];
    const emittedFinals = new Set();
    const load = (messageId, phase) => {
      const key = `${messageId}\u0000${phase}`;
      if (!provisional.has(key)) provisional.set(key, this.outputStore.getProvisional({
        native: binding.native, messageId, phase: provisionalPhase(binding, phase),
      }) ?? "");
      return provisional.get(key);
    };
    const put = (messageId, phase, value) => {
      const key = `${messageId}\u0000${phase}`;
      provisional.set(key, value);
      changed.add(key);
      deleted.delete(key);
    };
    const clear = (messageId, phase) => {
      const key = `${messageId}\u0000${phase}`;
      provisional.set(key, "");
      changed.delete(key);
      deleted.add(key);
    };
    const enqueueText = (text, event, index, kind) => {
      for (const [chunk, message] of buildSessionReply(text, snapshot).entries()) {
        deliveries.push({ nativeEventId: eventId(event, index, kind, chunk), event: { kind: "message", message } });
      }
    };

    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      if (!event || typeof event !== "object") continue;
      const messageId = publicId(event, index);
      if (isTerminalInput(event) && typeof event.text === "string" && event.text.trim()) {
        enqueueText(`${this.humanName} (terminal):\n${event.text}`, event, index, "terminal-input");
        continue;
      }
      if (event.type === "commentary_delta" || event.type === "output_delta" || event.type === "final_delta") {
        if (typeof event.text !== "string") continue;
        const phase = event.type === "final_delta" ? "final" : "commentary";
        put(messageId, phase, load(messageId, phase) + event.text);
        continue;
      }
      if ((event.type === "output" && event.phase === "commentary") || event.type === "commentary") {
        if (typeof event.text !== "string") continue;
        put(messageId, "commentary", event.text);
        if (this.postCommentary) enqueueText(event.text, event, index, "commentary");
        continue;
      }
      const isFinal = event.type === "final" || (event.type === "output" && event.phase === "final");
      if (!isFinal || emittedFinals.has(messageId)) continue;
      const finalText = typeof event.text === "string" && event.text.trim()
        ? event.text
        : load(messageId, "final") || load(messageId, "commentary");
      if (finalText) enqueueText(finalText, event, index, "final");
      clear(messageId, "final");
      clear(messageId, "commentary");
      emittedFinals.add(messageId);
    }
    const provisionals = [];
    for (const key of changed) {
      const [messageId, phase] = key.split("\u0000");
      provisionals.push({ messageId, phase: provisionalPhase(binding, phase), text: provisional.get(key) });
    }
    for (const key of deleted) {
      const [messageId, phase] = key.split("\u0000");
      provisionals.push({ messageId, phase: provisionalPhase(binding, phase), text: null });
    }
    return { deliveries, provisionals };
  }

  async #drain(binding, io) {
    if (!io?.postMessage) throw new TypeError("ioFactory must provide postMessage");
    for (;;) {
      this.bindingStore.assertRevision({ bindingId: binding.id, revision: binding.revision });
      const delivery = this.outputStore.claimNext({ bindingId: binding.id, bindingRevision: binding.revision });
      if (!delivery) return;
      let ts;
      try {
        this.bindingStore.assertRevision({ bindingId: binding.id, revision: binding.revision });
        const result = await io.postMessage(delivery.event.message);
        ts = slackTs(result);
        this.outputStore.markPosted({ deliveryId: delivery.id, bindingId: binding.id,
          bindingRevision: binding.revision, slackMessageTs: ts });
      } catch (error) {
        this.outputStore.markUncertain({ deliveryId: delivery.id, bindingId: binding.id,
          bindingRevision: binding.revision, reason: "post_outcome_unknown" });
        this.#log("session output post outcome is uncertain", error, binding);
        continue;
      }
      if (delivery.event.kind === "status_create") {
        this.outputStore.setStatusMessage({ bindingId: binding.id, bindingRevision: binding.revision,
          slackMessageTs: ts, fingerprint: delivery.event.fingerprint });
      }
    }
  }

  async #updateStatus(binding, io, snapshot, alive) {
    if (!io?.updateMessage || !io?.adoptMessage) return;
    const safeSnapshot = alive === false ? { ...snapshot, state: "disconnected" } : snapshot;
    const fingerprint = statusFingerprint(safeSnapshot);
    const existing = this.outputStore.getStatusMessage({ bindingId: binding.id, bindingRevision: binding.revision });
    // Initial creation is an outbox delivery. If its outcome is uncertain there
    // is deliberately no blind second post to discover a timestamp.
    if (!existing) return;
    if (existing?.fingerprint === fingerprint) return;
    const message = buildSessionStatus(safeSnapshot);
    this.bindingStore.assertRevision({ bindingId: binding.id, revision: binding.revision });
    await io.adoptMessage({ ts: existing.slackMessageTs });
    this.bindingStore.assertRevision({ bindingId: binding.id, revision: binding.revision });
    await io.updateMessage({ ...message, ts: existing.slackMessageTs });
    this.outputStore.setStatusMessage({ bindingId: binding.id, bindingRevision: binding.revision,
      slackMessageTs: existing.slackMessageTs, fingerprint });
  }

  #log(message, error, binding = null) {
    this.logger?.warn?.({ error: error?.message ?? String(error), bindingId: binding?.id }, message);
  }
}

function publicId(event, index) {
  const value = event.messageId ?? event.eventId ?? event.id ?? event.offset;
  return typeof value === "string" || typeof value === "number" ? String(value) : `poll-${index}`;
}

function eventId(event, index, kind, chunk) {
  const digest = createHash("sha256").update(JSON.stringify([event, index, kind, chunk])).digest("hex").slice(0, 24);
  return `${kind}:${publicId(event, index).slice(0, 900)}:${chunk}:${digest}`;
}

function isTerminalInput(event) {
  if (event.type !== "input" && event.type !== "submitted_input") return false;
  return event.origin === "terminal" || event.source === "terminal" || event.source === "interactive";
}

function slackTs(result) {
  const value = typeof result === "string" ? result : result?.ts;
  if (typeof value !== "string" || !value) throw new TypeError("postMessage did not return a Slack message timestamp");
  return value;
}

// Adapter snapshots carry undefined fields (e.g. lastFinal); the output store
// rejects those, and a rejected reset batch never advances the cursor.
function jsonSafeSnapshot(snapshot) {
  return JSON.parse(JSON.stringify(snapshot ?? {}));
}

function statusFingerprint(snapshot) {
  const stable = {
    state: snapshot?.state ?? null,
    tools: snapshot?.tools ?? null,
    turnFinishedAt: snapshot?.turnFinishedAt ?? null,
    elapsedBucket: snapshot?.state === 'working' && snapshot?.turnStartedAt ? Math.floor((Date.now() - snapshot.turnStartedAt) / 5000) : null,
    operationLabel: snapshot?.operationLabel ?? null,
    harness: snapshot?.harness ?? null,
    model: snapshot?.model ?? null,
    effort: snapshot?.effort ?? null,
    context: snapshot?.context ?? null,
    usage: snapshot?.usage ?? null,
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

function initialStatusEventId(binding) {
  return `initial-status:${binding.id}:${binding.revision}`;
}

function resetEventId(binding) {
  return `native-reset:${binding.id}:${binding.revision}`;
}

function provisionalPhase(binding, phase) {
  return `${phase}@binding-${binding.revision}`;
}
