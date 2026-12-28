/**
 * Discord messenger — a duck-typed object that mimics the @slack/bolt client's
 * nested surface (`chat.postMessage`/`update`/`delete`, `reactions.add`/
 * `remove`, `users.info`, `files.uploadV2`) over discord.js. The skills
 * subsystem (runner.js, output.js, reactions.js, index.js) was written against
 * the Slack client; handing it this object lets every skill run on Discord with
 * zero changes to that code. Only output.js formatting is platform-aware
 * (handled there via a `platform` param), because mrkdwn/Block Kit don't apply.
 *
 * Channel addressing: Slack uses (channel, ts); Discord uses (channelId,
 * messageId). thread_ts selects the thread channel; ts/timestamp selects a message.
 * Slack blocks are ignored.
 */

import { sendFilesInBatches } from "./uploads.js";

const DISCORD_LIMIT = 2000;
const MAX_MESSAGE_CHANNELS = 500;

// Slack emoji shortcodes → unicode. Covers every name the skills code emits
// (thumbsup/x/gear/eyes/white_check_mark) plus common aliases.
const EMOJI_MAP = {
  "+1": "👍", thumbsup: "👍", thumbs_up: "👍",
  "-1": "👎", thumbsdown: "👎", thumbs_down: "👎",
  x: "❌", gear: "⚙️", eyes: "👀",
  white_check_mark: "✅", v: "✌️", thought_balloon: "💭",
};

function toUnicode(name) {
  return EMOJI_MAP[name] || name;
}

export function allowedMentionsFor(text) {
  const users = new Set();
  for (const match of String(text || "").matchAll(/<@!?(\d+)>/g)) {
    users.add(match[1]);
    if (users.size === 20) break;
  }
  return { parse: [], users: [...users], repliedUser: false };
}

export function createDiscordMessenger(discordClient, { botUserId, logger = console } = {}) {
  // Retain thread targets for Slack-shaped calls that omit thread_ts.
  const messageChannels = new Map();
  function rememberMessage(messageId, channelId) {
    if (!messageId || !channelId) return;
    messageChannels.set(messageId, channelId);
    if (messageChannels.size > MAX_MESSAGE_CHANNELS) messageChannels.delete(messageChannels.keys().next().value);
  }
  function messageTarget(channelId, threadId, messageId) {
    return threadId || messageChannels.get(messageId) || channelId;
  }
  async function fetchChannel(channelId) {
    return discordClient.channels.fetch(channelId);
  }
  async function fetchMessage(channelId, messageId) {
    const channel = await fetchChannel(channelId);
    if (!channel?.messages?.fetch) return null;
    const message = await channel.messages.fetch(messageId);
    if (message) rememberMessage(messageId, channelId);
    return message;
  }

  return {
    chat: {
      async postMessage({ channel, thread_ts, text }) {
        const target = thread_ts || channel;
        const ch = await fetchChannel(target);
        if (!ch?.send) throw new Error(`Discord channel ${channel} not sendable`);
        const msg = await ch.send({ content: String(text || "").slice(0, DISCORD_LIMIT) || "…", allowedMentions: allowedMentionsFor(text) });
        rememberMessage(msg.id, target);
        // Return a Slack-shaped result: callers read `.ts` as the message key.
        return { ts: msg.id, id: msg.id, channel };
      },
      async update({ channel, thread_ts, ts, text }) {
        const msg = await fetchMessage(messageTarget(channel, thread_ts, ts), ts);
        if (msg) await msg.edit({ content: String(text || "").slice(0, DISCORD_LIMIT) || "…", allowedMentions: allowedMentionsFor(text) });
        return { ts, channel };
      },
      async delete({ channel, thread_ts, ts }) {
        const msg = await fetchMessage(messageTarget(channel, thread_ts, ts), ts);
        if (msg) await msg.delete();
      },
    },
    reactions: {
      async add({ channel, thread_ts, timestamp, name }) {
        const msg = await fetchMessage(messageTarget(channel, thread_ts, timestamp), timestamp);
        if (msg) await msg.react(toUnicode(name));
      },
      async remove({ channel, thread_ts, timestamp, name }) {
        const msg = await fetchMessage(messageTarget(channel, thread_ts, timestamp), timestamp);
        if (!msg) return;
        const unicode = toUnicode(name);
        const reaction = msg.reactions.cache.find((r) => r.emoji.name === unicode);
        if (reaction && botUserId) await reaction.users.remove(botUserId);
      },
    },
    users: {
      async info({ user }) {
        try {
          const u = await discordClient.users.fetch(user);
          // Slack-shaped: lookupReactor reads user.real_name||name, profile.email, is_bot.
          return { user: { id: u.id, name: u.username, real_name: u.globalName || u.username, profile: { email: null }, is_bot: u.bot } };
        } catch {
          return { user: { id: user, name: user, real_name: user, profile: { email: null }, is_bot: false } };
        }
      },
    },
    files: {
      async uploadV2({ channel_id, thread_ts, file_uploads = [], initial_comment }) {
        const target = thread_ts || channel_id;
        const ch = await fetchChannel(target);
        if (!ch?.send) return;
        const files = file_uploads.map((f) => ({ attachment: f.file, name: f.filename }));
        const messages = await sendFilesInBatches(ch, files, { content: initial_comment, allowedMentions: allowedMentionsFor(initial_comment), logger });
        for (const msg of messages) {
          rememberMessage(msg?.id, target);
        }
      },
    },
  };
}

export { toUnicode as _toUnicode };
