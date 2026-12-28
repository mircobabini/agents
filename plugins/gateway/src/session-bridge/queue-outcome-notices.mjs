import { NoticeOutboxPump, NoticeOutboxStore, plainNoticeMessage } from "./notice-outbox.mjs";
import { canonicalSessionThread } from "./session-thread.mjs";

export class QueueOutcomeNoticeError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "QueueOutcomeNoticeError";
    this.code = code;
  }
}

/** Durable notices for locally accepted queue entries which never reached the
 * native session. Prompt text is neither selected nor copied into this store.
 */
export class QueueOutcomeNoticeStore extends NoticeOutboxStore {
  constructor(database, options = {}) {
    super(database, {
      ...options,
      table: "bridge_queue_outcome_notices",
      errorClass: QueueOutcomeNoticeError,
      label: "queue notice",
      fields: (row) => ({ inputId: row.input_id, outcome: row.outcome }),
    });
    this.startupReconciled = false;
    this.#initialize();
  }

  /** Call once during startup, before accepting ingress. A process death can
   * leave dispatching indeterminate; it must never be replayed automatically.
   */
  reconcileStartup() {
    if (this.startupReconciled) return { alreadyReconciled: true, dispatchingUncertain: 0, orphanQueuedCanceled: 0, noticesEnqueued: 0 };
    const result = this.db.transaction(() => {
      const dispatchingUncertain = this.db.prepare(`
        UPDATE bridge_herdr_inputs SET state = 'uncertain'
        WHERE state = 'dispatching'
      `).run().changes;
      return { dispatchingUncertain, ...this.#reconcile() };
    }).immediate();
    this.startupReconciled = true;
    return { alreadyReconciled: false, ...result };
  }

  /** Safe for recurring polling. It never touches live dispatching entries. */
  reconcile() {
    return this.db.transaction(() => this.#reconcile()).immediate();
  }

  #reconcile() {
    const orphanQueued = this.db.prepare(`
      SELECT q.id
      FROM bridge_herdr_inputs q
      JOIN bridge_inbound_claims i ON i.claim_id = q.id
      JOIN bridge_bindings b ON b.id = i.binding_id AND b.revision = i.binding_revision
      WHERE q.state = 'queued' AND b.state <> 'active'
    `).all();
    const cancel = this.db.prepare("UPDATE bridge_herdr_inputs SET state = 'canceled' WHERE id = ? AND state = 'queued'");
    let orphanQueuedCanceled = 0;
    for (const row of orphanQueued) orphanQueuedCanceled += cancel.run(row.id).changes;

    // delivered is the provenance proof that service accepted this as queued
    // work. Direct dispatch failures use claimed/uncertain inbound receipts and
    // are deliberately excluded to avoid duplicate user notices.
    const outcomes = this.db.prepare(`
      SELECT q.id AS input_id, q.state AS input_state,
        i.workspace_id, i.channel_id, i.thread_ts
      FROM bridge_herdr_inputs q
      JOIN bridge_inbound_claims i ON i.claim_id = q.id
      WHERE q.state IN ('uncertain', 'rejected', 'canceled') AND i.state = 'delivered'
      ORDER BY q.created_at ASC, q.rowid ASC
    `).all();
    const insert = this.db.prepare(`
      INSERT INTO bridge_queue_outcome_notices (
        notice_id, input_id, outcome, workspace_id, channel_id, thread_ts,
        message_json, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      ON CONFLICT(input_id) DO NOTHING
    `);
    let noticesEnqueued = 0;
    for (const row of outcomes) {
      const thread = validateThread(row);
      const outcome = row.input_state === "canceled" ? "canceled" : "dispatch_unconfirmed";
      const timestamp = this.now();
      noticesEnqueued += insert.run(this._requiredString(this.idFactory(), "generated notice id"), row.input_id, outcome,
        thread.workspaceId, thread.channelId, thread.threadTs, JSON.stringify(outcomeMessage(outcome)),
        timestamp, timestamp).changes;
    }
    return { orphanQueuedCanceled, noticesEnqueued };
  }

  #initialize() {
    const inputTable = this.db.prepare(`
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bridge_herdr_inputs'
    `).get();
    if (!inputTable) throw new QueueOutcomeNoticeError("MISSING_INPUT_LEDGER", "native input ledger must exist first");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bridge_queue_outcome_notices (
        notice_id TEXT PRIMARY KEY, input_id TEXT NOT NULL UNIQUE,
        outcome TEXT NOT NULL CHECK (outcome IN ('dispatch_unconfirmed', 'canceled')),
        workspace_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
        message_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'posted', 'uncertain')),
        slack_message_ts TEXT, uncertainty_reason TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        FOREIGN KEY(input_id) REFERENCES bridge_herdr_inputs(id)
      );
      CREATE INDEX IF NOT EXISTS bridge_queue_outcome_notice_pending
      ON bridge_queue_outcome_notices(state, created_at);
    `);
  }
}

export class QueueOutcomeNoticePump extends NoticeOutboxPump {
  constructor(options = {}) {
    if (!options.store?.reconcile) throw new TypeError("store is required");
    super({ ...options, warning: "queue outcome notice is uncertain" });
  }

  beforeDrain() {
    this.store.reconcile();
  }
}

function outcomeMessage(outcome) {
  return plainNoticeMessage(outcome === "canceled"
    ? "A queued session message was canceled before it reached the native session."
    : "A queued session message could not be confirmed during dispatch. It was not retried; check the terminal before resending.");
}

function validateThread(row) {
  return canonicalSessionThread({ workspaceId: row.workspace_id, channelId: row.channel_id, threadTs: row.thread_ts },
    QueueOutcomeNoticeError, "INVALID_THREAD", "queue outcome is not owned by a canonical Slack DM thread");
}
