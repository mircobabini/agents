import { randomUUID } from "node:crypto";

const DELIVERY_STATES = new Set(["pending", "claimed", "posted", "uncertain", "canceled"]);
const DEFAULT_MAX_CURSOR_BYTES = 64 * 1024;
const DEFAULT_MAX_EVENT_BYTES = 256 * 1024;

export class BridgeOutputError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "BridgeOutputError";
    this.code = code;
  }
}

/**
 * Durable cursor and delivery outbox for native session output.
 *
 * A claimed delivery is deliberately not made pending on restart: if the
 * process died while posting, retrying could duplicate a Slack message.
 * Likewise, a successful Slack post followed by a database failure can only
 * be recorded as uncertain; this store cannot provide exactly-once delivery
 * across Slack and SQLite transactions.
 */
export class BridgeOutputStore {
  constructor(database, {
    now = () => new Date().toISOString(),
    idFactory = randomUUID,
    maxCursorBytes = DEFAULT_MAX_CURSOR_BYTES,
    maxEventBytes = DEFAULT_MAX_EVENT_BYTES,
  } = {}) {
    if (!database || typeof database.prepare !== "function" || typeof database.transaction !== "function") {
      throw new BridgeOutputError("INVALID_DATABASE", "an open better-sqlite3 database is required");
    }
    this.db = database;
    this.now = now;
    this.idFactory = idFactory;
    this.maxCursorBytes = positiveLimit(maxCursorBytes, "maxCursorBytes");
    this.maxEventBytes = positiveLimit(maxEventBytes, "maxEventBytes");
    this.#initialize();
  }

  getCursor({ native } = {}) {
    const identity = validateNative(native);
    const row = this.db.prepare(`
      SELECT cursor_json FROM bridge_native_output_cursors
      WHERE server_id = @serverId AND terminal_id = @terminalId AND native_session_id = @nativeSessionId
    `).get(identity);
    return row ? parseStoredJson(row.cursor_json, "CORRUPT_CURSOR") : null;
  }

  enqueueAndAdvance({ native, cursor, expectedCursor, event, nativeEventId, bindingId, bindingRevision } = {}) {
    const result = this.enqueueBatchAndAdvance({
      native,
      cursor,
      expectedCursor,
      events: [{ nativeEventId, event }],
      bindingId,
      bindingRevision,
    });
    return {
      enqueued: result.enqueuedCount === 1,
      duplicate: result.duplicate,
      delivery: result.deliveries[0],
    };
  }

  enqueueBatchAndAdvance({ native, cursor, expectedCursor, events, provisionalUpdates = [], bindingId, bindingRevision } = {}) {
    const identity = validateNative(native);
    const binding = validateBindingFence(bindingId, bindingRevision);
    const cursorJson = encodeJson(cursor, this.maxCursorBytes, "cursor");
    const expectedCursorJson = encodeJson(expectedCursor, this.maxCursorBytes, "expectedCursor");
    const batch = validateEventBatch(events, this.maxEventBytes);
    const provisionals = validateProvisionalUpdates(provisionalUpdates, this.maxEventBytes);

    return this.db.transaction(() => {
      this.#assertActiveBinding(binding, identity);
      const cursorRow = this.db.prepare(`
        SELECT cursor_json FROM bridge_native_output_cursors
        WHERE server_id = @serverId AND terminal_id = @terminalId AND native_session_id = @nativeSessionId
      `).get(identity);
      const currentCursorJson = cursorRow?.cursor_json ?? "null";
      const existingStatement = this.db.prepare(`
        SELECT * FROM bridge_native_output_deliveries
        WHERE binding_id = ? AND binding_revision = ? AND native_event_id = ?
      `);
      const existingRows = batch.map((item) => existingStatement.get(binding.id, binding.revision, item.nativeEventId));

      if (currentCursorJson !== expectedCursorJson) {
        const exactRetry = currentCursorJson === cursorJson && existingRows.every((row, index) =>
          row && deliveryMatches(row, identity, batch[index], cursorJson));
        if (exactRetry) {
          return {
            enqueuedCount: 0,
            duplicate: true,
            deliveries: existingRows.map(deliveryFromRow),
            cursor: parseStoredJson(currentCursorJson, "CORRUPT_CURSOR"),
          };
        }
        if (currentCursorJson === cursorJson && existingRows.some((row, index) =>
          row && !deliveryMatches(row, identity, batch[index], cursorJson))) {
          throw new BridgeOutputError("EVENT_CONFLICT", "native event ID was reused with different content, cursor, or stream");
        }
        throw new BridgeOutputError("STALE_CURSOR", "native output cursor changed before this batch was stored");
      }

      const timestamp = this.now();
      const upsertProvisional = this.db.prepare(`
        INSERT INTO bridge_native_output_provisionals (
          server_id, terminal_id, native_session_id, message_id, phase, text, updated_at
        ) VALUES (@serverId, @terminalId, @nativeSessionId, @messageId, @phase, @text, @timestamp)
        ON CONFLICT(server_id, terminal_id, native_session_id, message_id, phase)
        DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at
      `);
      const deleteProvisional = this.db.prepare(`
        DELETE FROM bridge_native_output_provisionals
        WHERE server_id = @serverId AND terminal_id = @terminalId AND native_session_id = @nativeSessionId
          AND message_id = @messageId AND phase = @phase
      `);
      for (const item of provisionals) {
        if (item.text === null) deleteProvisional.run({ ...identity, ...item });
        else upsertProvisional.run({ ...identity, ...item, timestamp });
      }
      const insert = this.db.prepare(`
        INSERT INTO bridge_native_output_deliveries (
          delivery_id, server_id, terminal_id, native_session_id, native_event_id,
          binding_id, binding_revision, event_json, cursor_json, state, created_at, updated_at
        ) VALUES (
          @deliveryId, @serverId, @terminalId, @nativeSessionId, @nativeEventId,
          @bindingId, @bindingRevision, @eventJson, @cursorJson, 'pending', @timestamp, @timestamp
        )
      `);
      const deliveryIds = [];
      let enqueuedCount = 0;
      for (let index = 0; index < batch.length; index += 1) {
        const item = batch[index];
        const existing = existingRows[index];
        if (existing) {
          if (!deliveryMatches(existing, identity, item, cursorJson)) {
            throw new BridgeOutputError("EVENT_CONFLICT", "native event ID was reused with different content, cursor, or stream");
          }
          deliveryIds.push(existing.delivery_id);
          continue;
        }
        const deliveryId = requiredString(this.idFactory(), "generated delivery id");
        insert.run({ deliveryId, ...identity, nativeEventId: item.nativeEventId, bindingId: binding.id,
          bindingRevision: binding.revision, eventJson: item.eventJson, cursorJson, timestamp });
        deliveryIds.push(deliveryId);
        enqueuedCount += 1;
      }
      this.db.prepare(`
        INSERT INTO bridge_native_output_cursors (
          server_id, terminal_id, native_session_id, cursor_json, updated_at
        ) VALUES (@serverId, @terminalId, @nativeSessionId, @cursorJson, @timestamp)
        ON CONFLICT(server_id, terminal_id, native_session_id)
        DO UPDATE SET cursor_json = excluded.cursor_json, updated_at = excluded.updated_at
      `).run({ ...identity, cursorJson, timestamp });
      return {
        enqueuedCount,
        duplicate: enqueuedCount === 0,
        deliveries: deliveryIds.map((id) => this.#getDeliveryById(id)),
        cursor: parseStoredJson(cursorJson, "CORRUPT_CURSOR"),
      };
    }).immediate();
  }

  getProvisional({ native, messageId, phase } = {}) {
    const identity = validateNative(native);
    const key = validateProvisionalKey({ messageId, phase });
    const row = this.db.prepare(`
      SELECT text FROM bridge_native_output_provisionals
      WHERE server_id = @serverId AND terminal_id = @terminalId AND native_session_id = @nativeSessionId
        AND message_id = @messageId AND phase = @phase
    `).get({ ...identity, ...key });
    return row?.text ?? null;
  }

  claimNext({ bindingId, bindingRevision } = {}) {
    const binding = validateBindingFence(bindingId, bindingRevision);
    return this.db.transaction(() => {
      if (!this.#isActiveBinding(binding)) {
        this.#cancelPending(binding, "binding_revision_mismatch");
        return null;
      }
      const row = this.db.prepare(`
        SELECT * FROM bridge_native_output_deliveries
        WHERE binding_id = ? AND binding_revision = ? AND state = 'pending'
        ORDER BY rowid ASC LIMIT 1
      `).get(binding.id, binding.revision);
      if (!row) return null;
      const timestamp = this.now();
      const result = this.db.prepare(`
        UPDATE bridge_native_output_deliveries
        SET state = 'claimed', updated_at = ?
        WHERE delivery_id = ? AND state = 'pending'
      `).run(timestamp, row.delivery_id);
      if (result.changes !== 1) throw new BridgeOutputError("DELIVERY_RACE", "delivery changed while being claimed");
      return this.#getDeliveryById(row.delivery_id);
    }).immediate();
  }

  markPosted({ deliveryId, bindingId, bindingRevision, slackMessageTs } = {}) {
    return this.#transitionClaimed({ deliveryId, bindingId, bindingRevision, state: "posted",
      slackMessageTs: requiredString(slackMessageTs, "slackMessageTs") });
  }

  markUncertain({ deliveryId, bindingId, bindingRevision, reason = "post_outcome_unknown" } = {}) {
    return this.#transitionClaimed({ deliveryId, bindingId, bindingRevision, state: "uncertain",
      reason: requiredString(reason, "reason") });
  }

  getDelivery({ deliveryId } = {}) {
    return this.#getDeliveryById(requiredString(deliveryId, "deliveryId"));
  }

  getDeliveryByNativeEvent({ bindingId, bindingRevision, nativeEventId } = {}) {
    const binding = validateBindingFence(bindingId, bindingRevision);
    const eventId = requiredString(nativeEventId, "nativeEventId");
    const row = this.db.prepare(`
      SELECT * FROM bridge_native_output_deliveries
      WHERE binding_id = ? AND binding_revision = ? AND native_event_id = ?
    `).get(binding.id, binding.revision, eventId);
    return row ? deliveryFromRow(row) : null;
  }

  setStatusMessage({ bindingId, bindingRevision, slackMessageTs, fingerprint = null } = {}) {
    const binding = validateBindingFence(bindingId, bindingRevision);
    const messageTs = requiredString(slackMessageTs, "slackMessageTs");
    return this.db.transaction(() => {
      this.#assertActiveBinding(binding);
      const timestamp = this.now();
      this.db.prepare(`
        INSERT INTO bridge_output_status_messages (
          binding_id, binding_revision, slack_message_ts, fingerprint, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(binding_id, binding_revision)
        DO UPDATE SET slack_message_ts = excluded.slack_message_ts,
          fingerprint = excluded.fingerprint, updated_at = excluded.updated_at
      `).run(binding.id, binding.revision, messageTs, optionalFingerprint(fingerprint), timestamp, timestamp);
      return this.getStatusMessage({ bindingId: binding.id, bindingRevision: binding.revision });
    }).immediate();
  }

  getStatusMessage({ bindingId, bindingRevision } = {}) {
    const binding = validateBindingFence(bindingId, bindingRevision);
    const row = this.db.prepare(`
      SELECT * FROM bridge_output_status_messages WHERE binding_id = ? AND binding_revision = ?
    `).get(binding.id, binding.revision);
    return row ? statusFromRow(row) : null;
  }

  #transitionClaimed({ deliveryId, bindingId, bindingRevision, state, slackMessageTs = null, reason = null }) {
    const id = requiredString(deliveryId, "deliveryId");
    const binding = validateBindingFence(bindingId, bindingRevision);
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM bridge_native_output_deliveries WHERE delivery_id = ?").get(id);
      if (!row || row.binding_id !== binding.id || row.binding_revision !== binding.revision) {
        throw new BridgeOutputError("BINDING_MISMATCH", "delivery does not belong to this binding revision");
      }
      if (row.state !== "claimed") {
        if (row.state === state) return deliveryFromRow(row);
        throw new BridgeOutputError("INVALID_DELIVERY_STATE", `delivery is already ${row.state}`);
      }
      const timestamp = this.now();
      this.db.prepare(`
        UPDATE bridge_native_output_deliveries
        SET state = ?, slack_message_ts = ?, uncertainty_reason = ?, updated_at = ?
        WHERE delivery_id = ? AND state = 'claimed'
      `).run(state, slackMessageTs, reason, timestamp, id);
      return this.#getDeliveryById(id);
    }).immediate();
  }

  #assertActiveBinding(binding, native = null) {
    const row = this.db.prepare("SELECT * FROM bridge_bindings WHERE id = ? AND revision = ? AND state = 'active'")
      .get(binding.id, binding.revision);
    if (!row) throw new BridgeOutputError("BINDING_MISMATCH", "binding ID/revision is not active");
    if (native && !rowMatchesNative(row, native)) {
      throw new BridgeOutputError("BINDING_MISMATCH", "binding does not own this native stream");
    }
    return row;
  }

  #isActiveBinding(binding) {
    return Boolean(this.db.prepare("SELECT 1 FROM bridge_bindings WHERE id = ? AND revision = ? AND state = 'active'")
      .get(binding.id, binding.revision));
  }

  #cancelPending(binding, reason) {
    const timestamp = this.now();
    return this.db.prepare(`
      UPDATE bridge_native_output_deliveries
      SET state = 'canceled', uncertainty_reason = ?, updated_at = ?
      WHERE binding_id = ? AND binding_revision = ? AND state = 'pending'
    `).run(reason, timestamp, binding.id, binding.revision).changes;
  }

  #getDeliveryById(id) {
    const row = this.db.prepare("SELECT * FROM bridge_native_output_deliveries WHERE delivery_id = ?").get(id);
    return row ? deliveryFromRow(row) : null;
  }

  #initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bridge_native_output_cursors (
        server_id TEXT NOT NULL, terminal_id TEXT NOT NULL, native_session_id TEXT NOT NULL,
        cursor_json TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(server_id, terminal_id, native_session_id)
      );
      CREATE TABLE IF NOT EXISTS bridge_native_output_deliveries (
        delivery_id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL, terminal_id TEXT NOT NULL, native_session_id TEXT NOT NULL,
        native_event_id TEXT NOT NULL,
        binding_id TEXT NOT NULL, binding_revision INTEGER NOT NULL,
        event_json TEXT NOT NULL, cursor_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'posted', 'uncertain', 'canceled')),
        slack_message_ts TEXT, uncertainty_reason TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(binding_id, binding_revision, native_event_id),
        FOREIGN KEY(binding_id) REFERENCES bridge_bindings(id)
      );
      CREATE INDEX IF NOT EXISTS bridge_native_output_pending
      ON bridge_native_output_deliveries(binding_id, binding_revision, state);
      CREATE TABLE IF NOT EXISTS bridge_output_status_messages (
        binding_id TEXT NOT NULL, binding_revision INTEGER NOT NULL,
        slack_message_ts TEXT NOT NULL, fingerprint TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(binding_id, binding_revision),
        FOREIGN KEY(binding_id) REFERENCES bridge_bindings(id)
      );
      CREATE TABLE IF NOT EXISTS bridge_native_output_provisionals (
        server_id TEXT NOT NULL, terminal_id TEXT NOT NULL, native_session_id TEXT NOT NULL,
        message_id TEXT NOT NULL, phase TEXT NOT NULL, text TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(server_id, terminal_id, native_session_id, message_id, phase)
      );
    `);
    const statusColumns = this.db.prepare("PRAGMA table_info(bridge_output_status_messages)").all();
    if (!statusColumns.some((column) => column.name === "fingerprint")) {
      this.db.exec("ALTER TABLE bridge_output_status_messages ADD COLUMN fingerprint TEXT");
    }
  }
}

function validateNative(native) {
  if (!native || typeof native !== "object") throw new BridgeOutputError("INVALID_NATIVE", "native identity is required");
  return {
    serverId: requiredString(native.serverId, "native.serverId"),
    terminalId: requiredString(native.terminalId, "native.terminalId"),
    nativeSessionId: requiredString(native.nativeSessionId, "native.nativeSessionId"),
  };
}

function validateBindingFence(bindingId, bindingRevision) {
  if (!Number.isSafeInteger(bindingRevision) || bindingRevision < 1) {
    throw new BridgeOutputError("INVALID_REVISION", "binding revision must be a positive safe integer");
  }
  return { id: requiredString(bindingId, "bindingId"), revision: bindingRevision };
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024 || /[\u0000-\u001f]/u.test(value)) {
    throw new BridgeOutputError("INVALID_INPUT", `${label} must be a non-empty safe string`);
  }
  return value;
}

function positiveLimit(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new BridgeOutputError("INVALID_INPUT", `${label} must be positive`);
  return value;
}

function encodeJson(value, maxBytes, label) {
  assertJsonValue(value, label, new Set());
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > maxBytes) throw new BridgeOutputError("VALUE_TOO_LARGE", `${label} exceeds byte limit`);
  return json;
}

function validateEventBatch(events, maxEventBytes) {
  if (!Array.isArray(events) || events.length > 1000) {
    throw new BridgeOutputError("INVALID_BATCH", "events must be an array of at most 1000 items");
  }
  const ids = new Set();
  return events.map((item, index) => {
    if (!item || typeof item !== "object") {
      throw new BridgeOutputError("INVALID_BATCH", `events[${index}] must be an object`);
    }
    const nativeEventId = requiredString(item.nativeEventId, `events[${index}].nativeEventId`);
    if (ids.has(nativeEventId)) throw new BridgeOutputError("INVALID_BATCH", "native event IDs must be unique within a batch");
    ids.add(nativeEventId);
    return { nativeEventId, eventJson: encodeJson(item.event, maxEventBytes, `events[${index}].event`) };
  });
}

function validateProvisionalKey({ messageId, phase } = {}) {
  return { messageId: requiredString(messageId, "messageId"), phase: requiredString(phase, "phase") };
}

function validateProvisionalUpdates(updates, maxBytes) {
  if (!Array.isArray(updates) || updates.length > 1000) {
    throw new BridgeOutputError("INVALID_BATCH", "provisionalUpdates must be an array of at most 1000 items");
  }
  const keys = new Set();
  return updates.map((item) => {
    const key = validateProvisionalKey(item);
    const id = `${key.messageId}\u0000${key.phase}`;
    if (keys.has(id)) throw new BridgeOutputError("INVALID_BATCH", "provisional keys must be unique within a batch");
    keys.add(id);
    if (item.text !== null && typeof item.text !== "string") {
      throw new BridgeOutputError("INVALID_BATCH", "provisional text must be a string or null");
    }
    if (item.text !== null && Buffer.byteLength(item.text) > maxBytes) {
      throw new BridgeOutputError("VALUE_TOO_LARGE", "provisional text exceeds byte limit");
    }
    return { ...key, text: item.text };
  });
}

function optionalFingerprint(value) {
  return value === null ? null : requiredString(value, "fingerprint");
}

function assertJsonValue(value, label, seen) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new BridgeOutputError("INVALID_JSON", `${label} contains a non-finite number`);
    return;
  }
  if (typeof value !== "object") throw new BridgeOutputError("INVALID_JSON", `${label} is not JSON-safe`);
  if (seen.has(value)) throw new BridgeOutputError("INVALID_JSON", `${label} contains a cycle`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertJsonValue(item, label, seen);
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new BridgeOutputError("INVALID_JSON", `${label} contains a non-plain object`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (key.length > 1024) throw new BridgeOutputError("INVALID_JSON", `${label} contains an oversized key`);
      assertJsonValue(item, label, seen);
    }
  }
  seen.delete(value);
}

function parseStoredJson(value, code) {
  try { return JSON.parse(value); } catch (cause) {
    throw new BridgeOutputError(code, "stored JSON is invalid", { cause });
  }
}

function rowMatchesNative(row, native) {
  return row.server_id === native.serverId && row.terminal_id === native.terminalId
    && row.native_session_id === native.nativeSessionId;
}

function deliveryMatches(row, native, item, cursorJson) {
  return rowMatchesNative(row, native) && row.native_event_id === item.nativeEventId
    && row.event_json === item.eventJson && row.cursor_json === cursorJson;
}

function deliveryFromRow(row) {
  if (!DELIVERY_STATES.has(row.state)) throw new BridgeOutputError("CORRUPT_DELIVERY", "invalid delivery state");
  return {
    id: row.delivery_id,
    native: { serverId: row.server_id, terminalId: row.terminal_id, nativeSessionId: row.native_session_id },
    nativeEventId: row.native_event_id,
    bindingId: row.binding_id,
    bindingRevision: row.binding_revision,
    event: parseStoredJson(row.event_json, "CORRUPT_EVENT"),
    cursor: parseStoredJson(row.cursor_json, "CORRUPT_CURSOR"),
    state: row.state,
    slackMessageTs: row.slack_message_ts,
    uncertaintyReason: row.uncertainty_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function statusFromRow(row) {
  return {
    bindingId: row.binding_id,
    bindingRevision: row.binding_revision,
    slackMessageTs: row.slack_message_ts,
    fingerprint: row.fingerprint ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
