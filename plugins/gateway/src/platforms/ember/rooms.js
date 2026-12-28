import { sqliteTimestamp, storeMessage } from "../../history/store.js";
import { fetchEmberThread, isSystemMessage, readWithClientKeys, toThreadMessage } from "./thread.js";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_PAGES = 5;

/** Ember message time as a Slack-style "seconds.micros" ts, so Slack-shaped code can sort and compare it. */
export function emberTs(createdAt) {
  const ms = Date.parse(createdAt || "");
  return Number.isFinite(ms) ? (ms / 1000).toFixed(6) : null;
}

/** The next-page cursor in a bot API Link header (`?before=` / `?after=`), or null. */
export function nextCursor(link) {
  const match = /[?&](before|after)=([^&>]+)>;\s*rel="next"/.exec(String(link || ""));
  return match ? { [match[1]]: decodeURIComponent(match[2]) } : null;
}

/**
 * The rooms a bot is configured to read (platforms.ember.rooms), through the
 * bot API. Two jobs: store every room message in the history DB (so room
 * context, search_messages and get_recent_messages work as on Slack, where
 * every channel message is an event), and give the Slack ambient responder
 * the few Slack Web API calls it uses, mapped onto Ember.
 */
export class EmberRooms {
  constructor({ client, deployment, settings, logger = console }) {
    this.client = client;
    this.deployment = deployment;
    this.settings = settings;
    this.logger = logger;
    this.rooms = settings.rooms;
    this.cursors = new Map();
    // Slack ts → Ember message id, for conversations.replies.
    this.ids = new Map();
    this.people = new Map();
    this.timer = null;
    this.running = false;
    this.busy = false;
  }

  get dbPath() {
    return this.deployment.history?.db_path;
  }

  start() {
    if (this.running || !this.rooms.length) return;
    this.running = true;
    const tick = () => this.ingestAll()
      .catch((err) => this.logger.warn?.(`[agents-gateway][ember] room read failed: ${err.message}`))
      .finally(() => {
        if (!this.running) return;
        this.timer = setTimeout(tick, this.settings.roomPollMs);
        this.timer.unref?.();
      });
    this.timer = setTimeout(tick, 3000);
    this.timer.unref?.();
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  url(roomId, query = "", key = this.client.botKey) {
    return `${this.settings.origin}/rooms/${encodeURIComponent(roomId)}/${encodeURIComponent(key)}/messages${query}`;
  }

  page(roomId, cursor = {}) {
    return readWithClientKeys(this.client, roomId, (key) => this.pageWith(key, roomId, cursor));
  }

  async pageWith(key, roomId, cursor = {}) {
    const params = new URLSearchParams(cursor).toString();
    let res;
    try {
      res = await this.client.fetchImpl(this.url(roomId, params ? `?${params}` : "", key), {
        headers: { Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`ember room read failed: ${err?.name || "Error"}`);
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`ember room read failed: HTTP ${res.status}`);
    }
    const body = await res.json();
    return { messages: Array.isArray(body) ? body : [], next: nextCursor(res.headers.get("link")) };
  }

  remember(message, roomId) {
    const mapped = toThreadMessage(message);
    const ts = emberTs(message.created_at);
    if (ts) this.ids.set(`${roomId}:${ts}`, mapped.id);
    if (mapped.user) this.people.set(mapped.user, { name: mapped.userName, isBot: Boolean(mapped.bot_id) });
    return { ...mapped, ts, room: roomId };
  }

  /** Store the room's messages posted since the last read (the newest page on the first read). */
  async ingest(room) {
    if (!this.client.botKey) return 0;
    let cursor = this.cursors.has(room.id) ? { after: this.cursors.get(room.id) } : {};
    let stored = 0;
    for (let i = 0; i < MAX_PAGES; i += 1) {
      const { messages, next } = await this.page(room.id, cursor);
      for (const raw of messages) {
        const message = this.remember(raw, room.id);
        if (!message.id) continue;
        this.cursors.set(room.id, message.id);
        // Join lines and huddle cards aren't conversation; the cursor still moves past them.
        if (isSystemMessage(message)) continue;
        if (!this.dbPath || message.user === this.client.botId || !message.plain) continue;
        storeMessage({
          dbPath: this.dbPath,
          platform: "ember",
          workspace: this.settings.workspace,
          channelId: room.id,
          channelName: room.name,
          threadId: room.id,
          channelType: "public",
          userId: message.user,
          userName: message.userName,
          role: "user",
          content: message.plain,
          metadata: { source: "ember-room" },
          platformMessageId: `${room.id}:${message.id}`,
          // Ember's created_at, so room context and threads show when each message was really posted.
          timestamp: sqliteTimestamp(raw.created_at),
        });
        stored += 1;
      }
      // Only paging forward continues; the first read takes the newest page alone.
      if (!cursor.after || !next?.after) break;
      cursor = next;
    }
    return stored;
  }

  async ingestAll() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const room of this.rooms) {
        try {
          await this.ingest(room);
        } catch (err) {
          this.logger.warn?.(`[agents-gateway][ember] room read failed room=${room.name}: ${err.message}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  /** Slack Web API calls the ambient responder makes, answered from Ember. */
  slackShim() {
    return {
      conversations: {
        list: async () => ({
          channels: this.rooms.map((room) => ({ id: room.id, name: room.name, is_member: true, is_private: false })),
          response_metadata: {},
        }),
        history: async ({ channel, oldest }) => {
          const oldestMs = Number(oldest) * 1000;
          const out = [];
          let cursor = {};
          for (let i = 0; i < MAX_PAGES; i += 1) {
            const { messages, next } = await this.page(channel, cursor);
            const mapped = messages.map((raw) => this.remember(raw, channel)).filter((m) => m.ts);
            out.push(...mapped);
            if (!next?.before || !mapped.length || Number(mapped[0].ts) * 1000 < oldestMs) break;
            cursor = next;
          }
          // Ember's timeline doesn't say which messages have replies; ask for each (replies() is one read).
          return {
            messages: out
              .filter((m) => Number(m.ts) * 1000 >= oldestMs)
              .map((m) => ({ ts: m.ts, user: m.user, bot_id: m.bot_id, subtype: m.subtype, text: m.text, id: m.id, reply_count: 1, files: m.rawAttachment ? [m.rawAttachment] : [] })),
          };
        },
        replies: async ({ channel, ts }) => {
          const id = this.ids.get(`${channel}:${ts}`);
          if (!id) return { messages: [] };
          const thread = await readWithClientKeys(this.client, channel, (key) => fetchEmberThread({ origin: this.settings.origin, roomId: channel, key, parentId: id, fetchImpl: this.client.fetchImpl }));
          return {
            messages: (thread || []).map((m, index) => {
              if (m.user) this.people.set(m.user, { name: m.userName, isBot: Boolean(m.bot_id) });
              // The parent keeps the ts it was listed under, so the responder can drop it.
              const mts = index === 0 ? ts : (m.ts ? (m.ts / 1000).toFixed(6) : ts);
              return { ts: mts, user: m.user, bot_id: m.bot_id, text: m.text, id: m.id };
            }),
          };
        },
      },
      users: {
        info: async ({ user }) => {
          const person = this.people.get(user) || {};
          return { user: { id: user, name: person.name || user, real_name: person.name || user, profile: { email: null }, is_bot: Boolean(person.isBot) } };
        },
      },
    };
  }
}
