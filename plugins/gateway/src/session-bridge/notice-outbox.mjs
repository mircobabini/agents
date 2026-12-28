import { randomUUID } from "node:crypto";
import { ANDROID_MESSAGE_ID } from "./android-thread.mjs";
import { SLACK_MESSAGE_TS } from "./session-thread.mjs";

const NOTICE_STATES = new Set(["pending", "claimed", "posted", "uncertain"]);

/**
 * Durable one-shot thread notices in a SQLite table. Each notice is claimed,
 * posted at most once, then marked posted or uncertain; it is never retried.
 * Subclasses own the table schema and how notices are enqueued.
 */
export class NoticeOutboxStore {
  #table;
  #label;
  #fields;

  constructor(database, {
    table, errorClass, label, fields = () => ({}),
    now = () => new Date().toISOString(), idFactory = randomUUID,
  } = {}) {
    if (!database?.prepare || !database?.transaction) throw new TypeError("database is required");
    this.db = database;
    this.now = now;
    this.idFactory = idFactory;
    this.errorClass = errorClass;
    this.#table = table;
    this.#label = label;
    this.#fields = fields;
  }

  claimNext() {
    return this.db.transaction(() => {
      const row = this.db.prepare(`
        SELECT * FROM ${this.#table} WHERE state = 'pending' ORDER BY rowid ASC LIMIT 1
      `).get();
      if (!row) return null;
      const changed = this.db.prepare(`
        UPDATE ${this.#table} SET state = 'claimed', updated_at = ?
        WHERE notice_id = ? AND state = 'pending'
      `).run(this.now(), row.notice_id).changes;
      if (changed !== 1) throw new this.errorClass("NOTICE_RACE", `${this.#label} changed while claimed`);
      return this.get({ noticeId: row.notice_id });
    }).immediate();
  }

  get({ noticeId } = {}) {
    const row = this.db.prepare(`SELECT * FROM ${this.#table} WHERE notice_id = ?`)
      .get(this._requiredString(noticeId, "noticeId"));
    return row ? this._noticeFromRow(row) : null;
  }

  markPosted({ noticeId, slackMessageTs } = {}) {
    return this.#finish(noticeId, "posted", requiredMessageTs(slackMessageTs, this.errorClass), null);
  }

  markUncertain({ noticeId, reason = "post_outcome_unknown" } = {}) {
    return this.#finish(noticeId, "uncertain", null, this._requiredString(reason, "reason"));
  }

  /** For subclasses only. */
  _requiredString(value, label) {
    if (typeof value !== "string" || !value || value.length > 1024 || /[\u0000-\u001f\u007f]/u.test(value)) {
      throw new this.errorClass("INVALID_INPUT", `${label} must be a non-empty safe string`);
    }
    return value;
  }

  #finish(noticeId, state, slackMessageTs, reason) {
    const id = this._requiredString(noticeId, "noticeId");
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT * FROM ${this.#table} WHERE notice_id = ?`).get(id);
      if (!row) throw new this.errorClass("NOTICE_NOT_FOUND", `${this.#label} was not found`);
      if (row.state !== "claimed") {
        if (row.state === state) return this._noticeFromRow(row);
        throw new this.errorClass("INVALID_NOTICE_STATE", `${this.#label} is already ${row.state}`);
      }
      this.db.prepare(`
        UPDATE ${this.#table}
        SET state = ?, slack_message_ts = ?, uncertainty_reason = ?, updated_at = ?
        WHERE notice_id = ? AND state = 'claimed'
      `).run(state, slackMessageTs, reason, this.now(), id);
      return this.get({ noticeId: id });
    }).immediate();
  }

  /** For subclasses only. */
  _noticeFromRow(row) {
    if (!row || !NOTICE_STATES.has(row.state)) throw new this.errorClass("CORRUPT_NOTICE", `invalid ${this.#label} row`);
    let message;
    try { message = JSON.parse(row.message_json); } catch (cause) {
      throw new this.errorClass("CORRUPT_NOTICE", `${this.#label} message is invalid`, { cause });
    }
    return {
      id: row.notice_id,
      ...this.#fields(row),
      thread: { workspaceId: row.workspace_id, channelId: row.channel_id, threadTs: row.thread_ts },
      message,
      state: row.state,
      slackMessageTs: row.slack_message_ts,
      uncertaintyReason: row.uncertainty_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

/** Drains a NoticeOutboxStore, posting each claimed notice exactly once. */
export class NoticeOutboxPump {
  constructor({ store, ioFactory, logger = console, warning = "thread notice outcome is uncertain" } = {}) {
    if (!store?.claimNext || !store?.markPosted || !store?.markUncertain) throw new TypeError("store is required");
    if (typeof ioFactory !== "function") throw new TypeError("ioFactory is required");
    this.store = store;
    this.ioFactory = ioFactory;
    this.logger = logger;
    this.warning = warning;
    this.inflight = null;
  }

  pollNow() {
    if (this.inflight) return this.inflight;
    this.inflight = this.#drain().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /** Runs before each drain; subclasses use it to enqueue new notices. */
  beforeDrain() {}

  async #drain() {
    this.beforeDrain();
    for (;;) {
      const notice = this.store.claimNext();
      if (!notice) return;
      try {
        // The factory receives only the immutable, prevalidated thread.
        const io = await this.ioFactory(notice.thread);
        if (!io?.postMessage) throw new TypeError("ioFactory must provide postMessage");
        const result = await io.postMessage(notice.message);
        const ts = typeof result === "string" ? result : result?.ts;
        this.store.markPosted({ noticeId: notice.id, slackMessageTs: ts });
      } catch (error) {
        this.store.markUncertain({ noticeId: notice.id, reason: "post_outcome_unknown" });
        this.logger?.warn?.({ error: error?.message ?? String(error), noticeId: notice.id }, this.warning);
      }
    }
  }
}

/** Slack message payload rendering `body` as plain text with no unfurls. */
export function plainNoticeMessage(body) {
  return {
    text: body,
    mrkdwn: false,
    blocks: [{ type: "section", text: { type: "plain_text", text: body, emoji: false } }],
    unfurl_links: false,
    unfurl_media: false,
  };
}

function requiredMessageTs(value, errorClass) {
  if (typeof value !== "string" || !(SLACK_MESSAGE_TS.test(value) || ANDROID_MESSAGE_ID.test(value))) {
    throw new errorClass("INVALID_SLACK_RESPONSE", "postMessage did not return a Slack message timestamp");
  }
  return value;
}
