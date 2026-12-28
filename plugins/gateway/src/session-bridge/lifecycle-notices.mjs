import { isAndroidThread } from "./android-thread.mjs";
import { NoticeOutboxPump, NoticeOutboxStore, plainNoticeMessage } from "./notice-outbox.mjs";
import { canonicalSessionThread } from "./session-thread.mjs";

export class BindingLifecycleNoticeError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "BindingLifecycleNoticeError";
    this.code = code;
  }
}

/**
 * Wraps BridgeBindingStore.attach so displacement and its old-thread closing
 * notice commit in one SQLite transaction. Integrators should use attach here,
 * rather than calling the binding store and notice store separately.
 */
export class BindingLifecycleCoordinator {
  constructor(bindingStore, noticeStore) {
    if (!bindingStore?.attach || !bindingStore?.db) throw new TypeError("bindingStore is required");
    if (!noticeStore?.enqueueDisplaced || noticeStore.db !== bindingStore.db) {
      throw new TypeError("noticeStore must use the binding store database");
    }
    this.bindingStore = bindingStore;
    this.noticeStore = noticeStore;
    this.db = bindingStore.db;
  }

  attach(args) {
    return this.db.transaction(() => {
      const result = this.bindingStore.attach(args);
      const notices = this.noticeStore.enqueueDisplaced({ attached: result.binding, displaced: result.displaced });
      return { ...result, lifecycleNotices: notices };
    }).immediate();
  }
}

export class BindingLifecycleNoticeStore extends NoticeOutboxStore {
  constructor(database, options = {}) {
    super(database, {
      ...options,
      table: "bridge_binding_lifecycle_notices",
      errorClass: BindingLifecycleNoticeError,
      label: "lifecycle notice",
      fields: (row) => ({
        displacedBindingId: row.displaced_binding_id,
        displacedBindingRevision: row.displaced_binding_revision,
        attachedBindingId: row.attached_binding_id,
        attachedBindingRevision: row.attached_binding_revision,
      }),
    });
    this.#initialize();
  }

  enqueueDisplaced({ attached, displaced } = {}) {
    if (!attached?.id || !Number.isSafeInteger(attached.revision) || !Array.isArray(displaced)) {
      throw new BindingLifecycleNoticeError("INVALID_BINDINGS", "attached and displaced bindings are required");
    }
    const destination = validateThread(attached.slack);
    const inserted = [];
    const seenThreads = new Set();
    for (const oldBinding of displaced) {
      if (!oldBinding?.id || !Number.isSafeInteger(oldBinding.revision)) {
        throw new BindingLifecycleNoticeError("INVALID_BINDINGS", "a displaced binding is invalid");
      }
      const oldThread = validateThread(oldBinding.slack);
      if (sameThread(oldThread, destination)) continue;
      const threadKey = JSON.stringify(oldThread);
      if (seenThreads.has(threadKey)) continue;
      seenThreads.add(threadKey);
      const timestamp = this.now();
      const id = this._requiredString(this.idFactory(), "generated notice id");
      const message = closingMessage(destination);
      this.db.prepare(`
        INSERT INTO bridge_binding_lifecycle_notices (
          notice_id, displaced_binding_id, displaced_binding_revision,
          attached_binding_id, attached_binding_revision,
          workspace_id, channel_id, thread_ts, message_json,
          state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
        ON CONFLICT(displaced_binding_id, displaced_binding_revision, workspace_id, channel_id, thread_ts)
        DO NOTHING
      `).run(id, oldBinding.id, oldBinding.revision, attached.id, attached.revision,
        oldThread.workspaceId, oldThread.channelId, oldThread.threadTs,
        JSON.stringify(message), timestamp, timestamp);
      const row = this.db.prepare(`
        SELECT * FROM bridge_binding_lifecycle_notices
        WHERE displaced_binding_id = ? AND displaced_binding_revision = ?
          AND workspace_id = ? AND channel_id = ? AND thread_ts = ?
      `).get(oldBinding.id, oldBinding.revision, oldThread.workspaceId, oldThread.channelId, oldThread.threadTs);
      inserted.push(this._noticeFromRow(row));
    }
    return inserted;
  }

  #initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bridge_binding_lifecycle_notices (
        notice_id TEXT PRIMARY KEY,
        displaced_binding_id TEXT NOT NULL, displaced_binding_revision INTEGER NOT NULL,
        attached_binding_id TEXT NOT NULL, attached_binding_revision INTEGER NOT NULL,
        workspace_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
        message_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'posted', 'uncertain')),
        slack_message_ts TEXT, uncertainty_reason TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(displaced_binding_id, displaced_binding_revision, workspace_id, channel_id, thread_ts),
        FOREIGN KEY(displaced_binding_id) REFERENCES bridge_bindings(id),
        FOREIGN KEY(attached_binding_id) REFERENCES bridge_bindings(id)
      );
      CREATE INDEX IF NOT EXISTS bridge_binding_lifecycle_notice_pending
      ON bridge_binding_lifecycle_notices(state, created_at);
    `);
  }
}

export class BindingLifecycleNoticePump extends NoticeOutboxPump {
  constructor(options = {}) {
    super({ ...options, warning: "displaced thread notice outcome is uncertain" });
  }
}

export function slackThreadDeepLink(thread) {
  const value = validateThread(thread);
  return `https://app.slack.com/client/${encodeURIComponent(value.workspaceId)}/${encodeURIComponent(value.channelId)}/thread-${encodeURIComponent(value.channelId)}-${encodeURIComponent(value.threadTs)}`;
}

function closingMessage(destination) {
  return plainNoticeMessage(isAndroidThread(destination)
    ? "This live session moved to a thread in the Android app."
    : `This live session moved to a new DM thread: ${slackThreadDeepLink(destination)}`);
}

function validateThread(thread) {
  return canonicalSessionThread(thread, BindingLifecycleNoticeError, "INVALID_THREAD", "a canonical Slack DM thread is required");
}

function sameThread(left, right) {
  return left.workspaceId === right.workspaceId && left.channelId === right.channelId && left.threadTs === right.threadTs;
}
