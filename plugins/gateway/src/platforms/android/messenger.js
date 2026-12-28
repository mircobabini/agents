/**
 * Android messenger — a duck-typed object matching the @slack/bolt client
 * surface the skills subsystem and reminder scheduler post through
 * (`chat.postMessage`/`update`/`delete`, `reactions.add`/`remove`,
 * `users.info`, `files.uploadV2`). Every call lands in the android store via
 * the `sink` (the channel client), which persists it and fans it out as SSE
 * `message.created` / `message.updated` events.
 *
 * Addressing: Slack's (channel, thread_ts) maps to an app thread id; `ts` is
 * the app message id. Slack blocks are ignored; text is standard markdown.
 */

const EMOJI_MAP = {
  "+1": "👍", thumbsup: "👍", thumbs_up: "👍",
  "-1": "👎", thumbsdown: "👎", thumbs_down: "👎",
  x: "❌", gear: "⚙️", eyes: "👀", warning: "⚠️",
  white_check_mark: "✅", heavy_check_mark: "✔️", v: "✌️", thought_balloon: "💭",
  octagonal_sign: "🛑", no_entry: "⛔", hourglass: "⌛", hourglass_flowing_sand: "⏳",
  rocket: "🚀", tada: "🎉", memo: "📝", mag: "🔍", bulb: "💡", bell: "🔔",
  alarm_clock: "⏰", calendar: "📅", fire: "🔥", sparkles: "✨", rock: "🪨",
  arrows_counterclockwise: "🔄", information_source: "ℹ️", red_circle: "🔴",
  large_green_circle: "🟢", large_yellow_circle: "🟡", paperclip: "📎",
};

const PROGRESS_NOTE_RE = /^_(Still working on|Worked on) `/;
const STATUS_RE = /^(Running `[^`]+`|Combo breaker —|`[^`]+` already finished)/;

// Slack-isms that leak through shared code paths: :shortcodes:, <@U123>
// mentions, and <url|label> links.
export function normalizeOutgoingText(text) {
  return String(text ?? "")
    .replace(/<@[!&]?[\w]+>\s?/g, "")
    .replace(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, "[$2]($1)")
    .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
    .replace(/(?<!\w):([a-z0-9_+-]+):(?::skin-tone-[2-6]:)?(?!\w)/gi, (match, name) => EMOJI_MAP[name.toLowerCase()] || match);
}

/** role/kind for a message posted outside the turn's own reply path. */
export function classifyPost(text) {
  if (PROGRESS_NOTE_RE.test(text)) return { role: "status", kind: "progress" };
  if (STATUS_RE.test(text)) return { role: "status", kind: "skill" };
  return { role: "assistant", kind: "skill" };
}

export function createAndroidMessenger(sink, { userInfo = null, logger = console } = {}) {
  return {
    chat: {
      async postMessage({ channel, thread_ts, text }) {
        const threadId = sink.resolveThreadId(channel, thread_ts);
        const clean = normalizeOutgoingText(text);
        const message = sink.postMessage({ threadId, text: clean, ...classifyPost(clean) });
        if (!message) throw new Error(`android thread ${thread_ts || channel} not found`);
        return { ok: true, ts: message.id, channel };
      },
      async update({ channel, ts, text }) {
        const clean = normalizeOutgoingText(text);
        const message = sink.updateMessage(ts, { text: clean, ...classifyPost(clean) });
        return { ok: Boolean(message), ts, channel };
      },
      async delete({ channel, ts }) {
        sink.deleteMessage(ts);
        return { ok: true, ts, channel };
      },
    },
    // No reactions in the app; the gear/eyes markers the runner adds are dropped.
    reactions: {
      async add() { return { ok: true }; },
      async remove() { return { ok: true }; },
    },
    users: {
      async info({ user }) {
        const u = userInfo || {};
        return { user: { id: user, name: u.name || user, real_name: u.name || user, profile: { email: u.email || null }, is_bot: false } };
      },
    },
    files: {
      async uploadV2({ channel_id, thread_ts, file_uploads = [], initial_comment }) {
        const threadId = sink.resolveThreadId(channel_id, thread_ts);
        const files = [];
        for (const upload of file_uploads) {
          try {
            files.push(await sink.storeFile(threadId, { name: upload.filename, source: upload.file }));
          } catch (err) {
            logger.error?.(`[agents-gateway][android] upload store failed: ${err.message}`);
          }
        }
        if (!files.length && !initial_comment) return { ok: false };
        const message = sink.postMessage({
          threadId,
          text: normalizeOutgoingText(initial_comment || ""),
          role: "assistant",
          kind: "skill",
          files,
        });
        return { ok: Boolean(message), files: files.map((f) => ({ id: f.id })) };
      },
    },
  };
}
