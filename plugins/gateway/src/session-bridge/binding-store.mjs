import { randomUUID } from "node:crypto";
import { claimsAndroid, isAndroidThread } from "./android-thread.mjs";

const BINDING_STATES = new Set(["active", "displaced", "detached", "exited"]);
const INBOUND_STATES = new Set(["claimed", "delivered", "uncertain"]);

export class BridgeBindingError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "BridgeBindingError";
    this.code = code;
  }
}

export class BridgeBindingStore {
  constructor(database, { now = () => new Date().toISOString(), idFactory = randomUUID } = {}) {
    if (!database || typeof database.prepare !== "function" || typeof database.transaction !== "function") {
      throw new BridgeBindingError("INVALID_DATABASE", "an open better-sqlite3 database is required");
    }
    this.db = database;
    this.now = now;
    this.idFactory = idFactory;
    this.#initialize();
    this.db.exec(`CREATE TABLE IF NOT EXISTS bridge_session_lists (
      workspace_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
      user_id TEXT NOT NULL, sessions_json TEXT NOT NULL,
      PRIMARY KEY (workspace_id, channel_id, thread_ts, user_id)
    )`);
  }

  saveSessionList({ slack, userId, sessions }) {
    const key = validateSlackThread(slack);
    this.db.prepare('INSERT OR REPLACE INTO bridge_session_lists VALUES (?, ?, ?, ?, ?)')
      .run(key.workspaceId, key.channelId, key.threadTs, userId, JSON.stringify(sessions));
  }

  getSessionList({ slack, userId }) {
    const key = validateSlackThread(slack);
    const row = this.db.prepare('SELECT sessions_json FROM bridge_session_lists WHERE workspace_id=? AND channel_id=? AND thread_ts=? AND user_id=?')
      .get(key.workspaceId, key.channelId, key.threadTs, userId);
    return row ? JSON.parse(row.sessions_json) : [];
  }

  attach({ native, slack, actorUserId } = {}) {
    const nativeIdentity = validateNative(native);
    const slackIdentity = validateSlackThread(slack);
    const actor = requiredString(actorUserId, "actorUserId");
    return this.db.transaction(() => {
      const displacedRows = this.db.prepare(`
        SELECT * FROM bridge_bindings
        WHERE state = 'active' AND (
          (server_id = @serverId AND terminal_id = @terminalId AND native_session_id = @nativeSessionId)
          OR
          (workspace_id = @workspaceId AND channel_id = @channelId AND thread_ts = @threadTs)
        )
        ORDER BY revision ASC
      `).all({ ...nativeIdentity, ...slackIdentity });
      const timestamp = this.now();
      if (displacedRows.length > 0) {
        const ids = displacedRows.map((row) => row.id);
        const placeholders = ids.map(() => "?").join(", ");
        this.db.prepare(`
          UPDATE bridge_bindings
          SET state = 'displaced', updated_at = ?, ended_at = ?, end_reason = 'reattached'
          WHERE state = 'active' AND id IN (${placeholders})
        `).run(timestamp, timestamp, ...ids);
        this.db.prepare(`
          UPDATE bridge_inbound_claims
          SET state = 'uncertain', updated_at = ?, uncertainty_reason = 'binding_displaced'
          WHERE state = 'claimed' AND binding_id IN (${placeholders})
        `).run(timestamp, ...ids);
      }

      const revision = Number(this.db.prepare("INSERT INTO bridge_binding_revisions DEFAULT VALUES").run().lastInsertRowid);
      const id = requiredString(this.idFactory(), "generated binding id");
      this.db.prepare(`
        INSERT INTO bridge_bindings (
          id, revision, server_id, terminal_id, native_session_id,
          workspace_id, channel_id, thread_ts, actor_user_id,
          state, created_at, updated_at
        ) VALUES (
          @id, @revision, @serverId, @terminalId, @nativeSessionId,
          @workspaceId, @channelId, @threadTs, @actorUserId,
          'active', @timestamp, @timestamp
        )
      `).run({
        id,
        revision,
        ...nativeIdentity,
        ...slackIdentity,
        actorUserId: actor,
        timestamp,
      });
      return {
        binding: this.#getBindingById(id),
        displaced: displacedRows.map((row) => this.#getBindingById(row.id)),
      };
    }).immediate();
  }

  getByNative({ native, activeOnly = true } = {}) {
    const identity = validateNative(native);
    const stateClause = activeOnly ? "AND state = 'active'" : "";
    const row = this.db.prepare(`
      SELECT * FROM bridge_bindings
      WHERE server_id = @serverId AND terminal_id = @terminalId AND native_session_id = @nativeSessionId
      ${stateClause}
      ORDER BY revision DESC LIMIT 1
    `).get(identity);
    return row ? bindingFromRow(row) : null;
  }

  // Latest-first rows for one workspace, optionally only those touched since a
  // timestamp; used to mirror android binding state onto app threads.
  // Page with afterRevision (the last row's revision) until a short page.
  listByWorkspace({ workspaceId, updatedSince = null, afterRevision = 0, limit = 500 } = {}) {
    const workspace = requiredString(workspaceId, "workspaceId");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) {
      throw new BridgeBindingError("INVALID_INPUT", "limit must be an integer between 1 and 5000");
    }
    if (!Number.isSafeInteger(afterRevision) || afterRevision < 0) throw new BridgeBindingError("INVALID_INPUT", "afterRevision must be a non-negative integer");
    const rows = updatedSince === null
      ? this.db.prepare("SELECT * FROM bridge_bindings WHERE workspace_id = ? AND revision > ? ORDER BY revision ASC LIMIT ?").all(workspace, afterRevision, limit)
      : this.db.prepare("SELECT * FROM bridge_bindings WHERE workspace_id = ? AND updated_at >= ? AND revision > ? ORDER BY revision ASC LIMIT ?")
        .all(workspace, requiredString(updatedSince, "updatedSince"), afterRevision, limit);
    return rows.map(bindingFromRow);
  }

  getByThread({ slack, activeOnly = true } = {}) {
    const identity = validateSlackThread(slack);
    const stateClause = activeOnly ? "AND state = 'active'" : "";
    const row = this.db.prepare(`
      SELECT * FROM bridge_bindings
      WHERE workspace_id = @workspaceId AND channel_id = @channelId AND thread_ts = @threadTs
      ${stateClause}
      ORDER BY revision DESC LIMIT 1
    `).get(identity);
    return row ? bindingFromRow(row) : null;
  }

  listActive({ limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new BridgeBindingError("INVALID_INPUT", "limit must be an integer between 1 and 1000");
    }
    return this.db.prepare(`
      SELECT * FROM bridge_bindings
      WHERE state = 'active'
      ORDER BY revision ASC LIMIT ?
    `).all(limit).map(bindingFromRow);
  }

  assertRevision({ bindingId, revision } = {}) {
    const id = requiredString(bindingId, "bindingId");
    const expectedRevision = requiredRevision(revision);
    const row = this.db.prepare("SELECT * FROM bridge_bindings WHERE id = ?").get(id);
    if (!row || row.revision !== expectedRevision) {
      throw new BridgeBindingError("BINDING_MISMATCH", "binding ID/revision fence does not match");
    }
    if (row.state !== "active") {
      throw new BridgeBindingError("BINDING_INACTIVE", `binding is ${row.state}`);
    }
    return bindingFromRow(row);
  }

  detach({ bindingId, revision, reason = "detached" } = {}) {
    return this.#endBinding({ bindingId, revision, state: "detached", reason });
  }

  exit({ bindingId, revision, reason = "native_exit" } = {}) {
    return this.#endBinding({ bindingId, revision, state: "exited", reason });
  }

  claimInbound({ slackMessage, bindingId, bindingRevision, ingressSurface = "unknown" } = {}) {
    const message = validateSlackMessage(slackMessage);
    const surface = requiredString(ingressSurface, "ingressSurface");
    return this.db.transaction(() => {
      const binding = this.assertRevision({ bindingId, revision: bindingRevision });
      assertMessageMatchesBinding(message, binding);
      const existing = this.db.prepare(`
        SELECT * FROM bridge_inbound_claims
        WHERE workspace_id = @workspaceId AND channel_id = @channelId AND message_ts = @messageTs
      `).get(message);
      if (existing) {
        if (existing.binding_id !== binding.id || existing.binding_revision !== binding.revision) {
          throw new BridgeBindingError("BINDING_MISMATCH", "inbound message was already claimed by another binding revision");
        }
        return { claimed: false, duplicate: true, claim: inboundFromRow(existing) };
      }
      const timestamp = this.now();
      const claimId = requiredString(this.idFactory(), "generated claim id");
      this.db.prepare(`
        INSERT INTO bridge_inbound_claims (
          claim_id, workspace_id, channel_id, thread_ts, message_ts,
          binding_id, binding_revision, ingress_surface, state, created_at, updated_at
        ) VALUES (
          @claimId, @workspaceId, @channelId, @threadTs, @messageTs,
          @bindingId, @bindingRevision, @ingressSurface, 'claimed', @timestamp, @timestamp
        )
      `).run({
        claimId,
        ...message,
        bindingId: binding.id,
        bindingRevision: binding.revision,
        ingressSurface: surface,
        timestamp,
      });
      return { claimed: true, duplicate: false, claim: this.#getInboundById(claimId) };
    }).immediate();
  }

  markDelivered({ claimId, bindingId, bindingRevision } = {}) {
    return this.#transitionInbound({ claimId, bindingId, bindingRevision, state: "delivered" });
  }

  markUncertain({ claimId, bindingId, bindingRevision, reason = "delivery_unknown" } = {}) {
    return this.#transitionInbound({ claimId, bindingId, bindingRevision, state: "uncertain", reason });
  }

  getInbound({ workspaceId, channelId, messageTs } = {}) {
    const identity = {
      workspaceId: requiredString(workspaceId, "workspaceId"),
      channelId: requiredString(channelId, "channelId"),
      messageTs: requiredString(messageTs, "messageTs"),
    };
    const row = this.db.prepare(`
      SELECT * FROM bridge_inbound_claims
      WHERE workspace_id = @workspaceId AND channel_id = @channelId AND message_ts = @messageTs
    `).get(identity);
    return row ? inboundFromRow(row) : null;
  }

  #endBinding({ bindingId, revision, state, reason }) {
    const id = requiredString(bindingId, "bindingId");
    const expectedRevision = requiredRevision(revision);
    const endReason = requiredString(reason, "reason");
    return this.db.transaction(() => {
      const binding = this.assertRevision({ bindingId: id, revision: expectedRevision });
      const timestamp = this.now();
      const result = this.db.prepare(`
        UPDATE bridge_bindings SET state = ?, updated_at = ?, ended_at = ?, end_reason = ?
        WHERE id = ? AND revision = ? AND state = 'active'
      `).run(state, timestamp, timestamp, endReason, id, expectedRevision);
      if (result.changes !== 1) throw new BridgeBindingError("BINDING_MISMATCH", "binding changed during detach");
      this.db.prepare(`
        UPDATE bridge_inbound_claims
        SET state = 'uncertain', updated_at = ?, uncertainty_reason = 'binding_ended'
        WHERE binding_id = ? AND binding_revision = ? AND state = 'claimed'
      `).run(timestamp, id, expectedRevision);
      return { ...binding, state, updatedAt: timestamp, endedAt: timestamp, endReason };
    }).immediate();
  }

  #transitionInbound({ claimId, bindingId, bindingRevision, state, reason = null }) {
    const id = requiredString(claimId, "claimId");
    const uncertaintyReason = state === "uncertain" ? requiredString(reason, "reason") : null;
    return this.db.transaction(() => {
      const binding = this.assertRevision({ bindingId, revision: bindingRevision });
      const claim = this.#getInboundById(id);
      if (!claim || claim.bindingId !== binding.id || claim.bindingRevision !== binding.revision) {
        throw new BridgeBindingError("BINDING_MISMATCH", "claim does not belong to this binding revision");
      }
      if (claim.state !== "claimed") {
        if (claim.state === state) return claim;
        throw new BridgeBindingError("INVALID_CLAIM_STATE", `claim is already ${claim.state}`);
      }
      const timestamp = this.now();
      const result = this.db.prepare(`
        UPDATE bridge_inbound_claims
        SET state = ?, updated_at = ?, uncertainty_reason = ?
        WHERE claim_id = ? AND binding_id = ? AND binding_revision = ? AND state = 'claimed'
      `).run(state, timestamp, uncertaintyReason, id, binding.id, binding.revision);
      if (result.changes !== 1) throw new BridgeBindingError("BINDING_MISMATCH", "claim changed during delivery transition");
      return this.#getInboundById(id);
    }).immediate();
  }

  #getBindingById(id) {
    const row = this.db.prepare("SELECT * FROM bridge_bindings WHERE id = ?").get(id);
    return row ? bindingFromRow(row) : null;
  }

  #getInboundById(id) {
    const row = this.db.prepare("SELECT * FROM bridge_inbound_claims WHERE claim_id = ?").get(id);
    return row ? inboundFromRow(row) : null;
  }

  #initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bridge_binding_revisions (
        revision INTEGER PRIMARY KEY AUTOINCREMENT
      );

      CREATE TABLE IF NOT EXISTS bridge_bindings (
        id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL UNIQUE,
        server_id TEXT NOT NULL,
        terminal_id TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'displaced', 'detached', 'exited')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        ended_at TEXT,
        end_reason TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS bridge_bindings_one_active_native
      ON bridge_bindings(server_id, terminal_id, native_session_id)
      WHERE state = 'active';

      CREATE UNIQUE INDEX IF NOT EXISTS bridge_bindings_one_active_thread
      ON bridge_bindings(workspace_id, channel_id, thread_ts)
      WHERE state = 'active';

      CREATE TABLE IF NOT EXISTS bridge_inbound_claims (
        claim_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        message_ts TEXT NOT NULL,
        binding_id TEXT NOT NULL,
        binding_revision INTEGER NOT NULL,
        ingress_surface TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('claimed', 'delivered', 'uncertain')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        uncertainty_reason TEXT,
        UNIQUE(workspace_id, channel_id, message_ts),
        FOREIGN KEY(binding_id) REFERENCES bridge_bindings(id)
      );
    `);
  }
}

function validateNative(native) {
  if (!native || typeof native !== "object") throw new BridgeBindingError("INVALID_NATIVE", "native identity is required");
  return {
    serverId: requiredString(native.serverId, "native.serverId"),
    terminalId: requiredString(native.terminalId, "native.terminalId"),
    nativeSessionId: requiredString(native.nativeSessionId, "native.nativeSessionId"),
  };
}

function validateSlackThread(slack) {
  if (!slack || typeof slack !== "object") throw new BridgeBindingError("INVALID_THREAD", "Slack thread identity is required");
  if (claimsAndroid(slack) && !isAndroidThread(slack)) {
    throw new BridgeBindingError("INVALID_THREAD", "android threads require workspace android, channel android, and an app thread id");
  }
  return {
    workspaceId: requiredString(slack.workspaceId, "slack.workspaceId"),
    channelId: requiredString(slack.channelId, "slack.channelId"),
    threadTs: requiredString(slack.threadTs, "slack.threadTs"),
  };
}

function validateSlackMessage(message) {
  const thread = validateSlackThread(message);
  return { ...thread, messageTs: requiredString(message.messageTs, "slackMessage.messageTs") };
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024 || /[\u0000-\u001f]/u.test(value)) {
    throw new BridgeBindingError("INVALID_INPUT", `${label} must be a non-empty safe string`);
  }
  return value;
}

function requiredRevision(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BridgeBindingError("INVALID_REVISION", "binding revision must be a positive safe integer");
  }
  return value;
}

function assertMessageMatchesBinding(message, binding) {
  if (
    message.workspaceId !== binding.slack.workspaceId
    || message.channelId !== binding.slack.channelId
    || message.threadTs !== binding.slack.threadTs
  ) {
    throw new BridgeBindingError("BINDING_MISMATCH", "inbound message does not belong to the bound Slack thread");
  }
}

function bindingFromRow(row) {
  if (!row || !BINDING_STATES.has(row.state)) throw new BridgeBindingError("CORRUPT_BINDING", "invalid binding row");
  return {
    id: row.id,
    revision: row.revision,
    native: {
      serverId: row.server_id,
      terminalId: row.terminal_id,
      nativeSessionId: row.native_session_id,
    },
    slack: {
      workspaceId: row.workspace_id,
      channelId: row.channel_id,
      threadTs: row.thread_ts,
    },
    actorUserId: row.actor_user_id,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
    endReason: row.end_reason,
  };
}

function inboundFromRow(row) {
  if (!row || !INBOUND_STATES.has(row.state)) throw new BridgeBindingError("CORRUPT_CLAIM", "invalid inbound claim row");
  return {
    id: row.claim_id,
    slackMessage: {
      workspaceId: row.workspace_id,
      channelId: row.channel_id,
      threadTs: row.thread_ts,
      messageTs: row.message_ts,
    },
    bindingId: row.binding_id,
    bindingRevision: row.binding_revision,
    ingressSurface: row.ingress_surface,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    uncertaintyReason: row.uncertainty_reason,
  };
}
