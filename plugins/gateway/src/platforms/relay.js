/**
 * Cross-platform activity relay (optional, configurable).
 *
 * Mirrors inbound/outbound platform traffic (Walkie P2P, X mentions/DMs, etc.)
 * into a configured Slack DM/channel or any registered gateway messenger
 * (such as Ember or Discord) so a human keeps passive visibility.
 *
 *   - Disabled unless `relay.enabled` is true.
 *   - Defaults `platform` to `"slack"` (reusing a Slack workspace's bot token
 *     and resolving either `channel` or `dm_email`).
 *   - For other platforms (e.g. `platform: "ember"`), resolves the registered
 *     messenger lazily via `getMessenger(platform, workspace)` and posts to
 *     `relay.channel`.
 *
 * One thread per `peerKey`. A new thread starts after `thread_idle_min` of
 * silence (or when `thread: false` is set).
 */

import { getMessenger } from "../services/reminders/messengers.js";

const SLACK_API = "https://slack.com/api";

function truncate(str, max = 3000) {
  if (!str || str.length <= max) return str;
  return str.slice(0, max) + "…";
}

function quoteLines(str) {
  return truncate(str).replace(/\r\n?/g, "\n").replace(/\n/g, "\n> ");
}

export class ActivityRelay {
  /**
   * @param {object} opts
   * @param {object} opts.deployment - resolved deployment config
   * @param {object} opts.relayConfig - platform relay config block
   * @param {string} [opts.sourceLabel="activity"] - log label (e.g. "walkie", "x")
   * @param {string} [opts.inboundIcon="📡"]
   * @param {string} [opts.outboundIcon="🤖"]
   * @param {object} [opts.logger]
   * @param {Function} [opts.getMessengerImpl]
   */
  constructor({
    deployment,
    relayConfig,
    sourceLabel = "activity",
    inboundIcon = "📡",
    outboundIcon = "🤖",
    logger = console,
    getMessengerImpl = getMessenger,
  }) {
    this.deployment = deployment;
    this.config = relayConfig || {};
    this.sourceLabel = sourceLabel;
    this.inboundIcon = inboundIcon;
    this.outboundIcon = outboundIcon;
    this.logger = logger;
    this.getMessengerImpl = getMessengerImpl;

    this.platform = String(this.config.platform || "slack").trim().toLowerCase() || "slack";
    this.workspace = String(this.config.slack_workspace || this.config.workspace || "*").trim() || "*";
    this.enabled = false;
    this.token = null;
    this.channelId = null;
    this.assistantName = deployment?.identity?.assistant_name || "Assistant";
    this.threadEnabled = this.config.thread !== false;
    this.threadIdleMs = Number.isFinite(this.config.thread_idle_min)
      ? this.config.thread_idle_min * 60 * 1000
      : 30 * 60 * 1000;

    // peerKey → { threadTs, lastActivity }
    this.peerThreads = new Map();
  }

  /** Resolve the bot token from a configured Slack workspace. */
  resolveToken() {
    if (this.platform !== "slack") return null;
    const wsId = this.config.slack_workspace || this.config.workspace;
    const workspaces = this.deployment?.platforms?.slack?.workspaces;
    if (!this.deployment?.platforms?.slack?.enabled) return null;
    if (!Array.isArray(workspaces) || !wsId) return null;
    const ws = workspaces.find((w) => w.id === wsId);
    return ws?.bot_token || (ws?.bot_token_env ? process.env[ws.bot_token_env] : null) || null;
  }

  async slackCall(method, body) {
    const res = await fetch(`${SLACK_API}/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  /**
   * Initialize relay destination.
   * Slack resolves `channel` or opens a DM via `dm_email`.
   * Non-Slack platforms resolve their messenger lazily on `post()` to avoid startup ordering races.
   */
  async init() {
    if (this.config.enabled !== true) {
      this.logger.log?.(`[agents-gateway][${this.sourceLabel}] relay disabled (relay.enabled not true)`);
      return;
    }

    if (this.platform !== "slack") {
      if (!this.config.channel) {
        this.logger.warn?.(`[agents-gateway][${this.sourceLabel}] ${this.platform} relay enabled without channel id — relay off`);
        return;
      }
      this.channelId = String(this.config.channel).trim();
      this.workspace = String(this.config.workspace || "*").trim() || "*";
      this.enabled = true;
      this.logger.log?.(
        `[agents-gateway][${this.sourceLabel}] ${this.platform} relay on → ${this.channelId} (workspace ${this.workspace})`,
      );
      return;
    }

    this.token = this.resolveToken();
    if (!this.token) {
      this.logger.warn?.(
        `[agents-gateway][${this.sourceLabel}] Slack relay enabled but no usable token for workspace "${this.config.slack_workspace || this.config.workspace || "(unset)"}" — relay off`,
      );
      return;
    }

    try {
      if (this.config.channel) {
        this.channelId = this.config.channel;
      } else if (this.config.dm_email) {
        const byEmail = await fetch(
          `${SLACK_API}/users.lookupByEmail?email=${encodeURIComponent(this.config.dm_email)}`,
          { headers: { Authorization: `Bearer ${this.token}` } },
        ).then((r) => r.json());
        if (!byEmail.ok || !byEmail.user?.id) {
          this.logger.warn?.(`[agents-gateway][${this.sourceLabel}] Slack relay: could not find user for ${this.config.dm_email}: ${byEmail.error}`);
          return;
        }
        const opened = await this.slackCall("conversations.open", { users: byEmail.user.id });
        if (!opened.ok || !opened.channel?.id) {
          this.logger.warn?.(`[agents-gateway][${this.sourceLabel}] Slack relay: could not open DM: ${opened.error}`);
          return;
        }
        this.channelId = opened.channel.id;
      } else {
        this.logger.warn?.(`[agents-gateway][${this.sourceLabel}] Slack relay enabled but neither channel nor dm_email set — relay off`);
        return;
      }

      this.enabled = true;
      this.logger.log?.(
        `[agents-gateway][${this.sourceLabel}] Slack relay on → ${this.channelId} (workspace ${this.config.slack_workspace || this.config.workspace})`,
      );
    } catch (err) {
      this.logger.warn?.(`[agents-gateway][${this.sourceLabel}] Slack relay init failed: ${err.message}`);
    }
  }

  bold(text) {
    return this.platform === "slack" ? `*${text}*` : `**${text}**`;
  }

  getThreadTs(peerKey) {
    if (!this.threadEnabled) return null;
    const entry = this.peerThreads.get(peerKey);
    if (entry && Date.now() - entry.lastActivity < this.threadIdleMs) return entry.threadTs;
    return null;
  }

  formatThreadTs(threadTs) {
    if (!threadTs) return null;
    if (this.platform === "ember") {
      const s = String(threadTs);
      return s.includes(":") ? s : `${this.channelId}:${s}`;
    }
    return threadTs;
  }

  async post(text, threadTs = null) {
    if (!this.enabled) return null;
    if (this.platform === "slack") {
      try {
        const body = { channel: this.channelId, text, unfurl_links: false, unfurl_media: false };
        if (threadTs) body.thread_ts = threadTs;
        const data = await this.slackCall("chat.postMessage", body);
        if (!data.ok) {
          this.logger.warn?.(`[agents-gateway][${this.sourceLabel}] Slack relay post failed: ${data.error}`);
          return null;
        }
        return data.ts;
      } catch (err) {
        this.logger.warn?.(`[agents-gateway][${this.sourceLabel}] Slack relay post error: ${err.message}`);
        return null;
      }
    }

    const messenger = this.getMessengerImpl?.(this.platform, this.workspace);
    if (!messenger?.chat?.postMessage) {
      this.logger.warn?.(
        `[agents-gateway][${this.sourceLabel}] ${this.platform} relay messenger unavailable (workspace ${this.workspace})`,
      );
      return null;
    }

    try {
      const formattedThreadTs = this.formatThreadTs(threadTs);
      const data = await messenger.chat.postMessage({
        channel: this.channelId,
        text,
        ...(formattedThreadTs ? { thread_ts: formattedThreadTs } : {}),
      });
      if (data?.ok === false) {
        this.logger.warn?.(`[agents-gateway][${this.sourceLabel}] ${this.platform} relay post failed: ${data.error || "unknown error"}`);
        return null;
      }
      return data?.ts ? String(data.ts) : null;
    } catch (err) {
      this.logger.warn?.(`[agents-gateway][${this.sourceLabel}] ${this.platform} relay post error: ${err.message}`);
      return null;
    }
  }

  async relayThreaded(peerKey, text) {
    if (!this.threadEnabled) {
      await this.post(text, null);
      return;
    }
    const threadTs = this.getThreadTs(peerKey);
    const ts = await this.post(text, threadTs);
    if (ts) this.peerThreads.set(peerKey, { threadTs: threadTs || ts, lastActivity: Date.now() });
  }

  async relayInbound(peerKey, message, { sender, label, url, note } = {}) {
    if (!this.enabled) return;
    const who = sender || peerKey;
    const tag = label ? (note ? `${label} · ${note}` : label) : `#${peerKey}`;
    const urlLine = url ? `\n${url}` : "";
    await this.relayThreaded(
      peerKey,
      `${this.inboundIcon} ${this.bold(who)} → ${this.bold(this.assistantName)}  _(${tag})_\n> ${quoteLines(message)}${urlLine}`,
    );
  }

  async relayOutbound(peerKey, message, { recipient, label, url } = {}) {
    if (!this.enabled) return;
    const to = recipient || peerKey;
    const tag = label || `#${peerKey}`;
    const urlLine = url ? `\n${url}` : "";
    await this.relayThreaded(
      peerKey,
      `${this.outboundIcon} ${this.bold(this.assistantName)} → ${this.bold(to)}  _(${tag})_\n> ${quoteLines(message)}${urlLine}`,
    );
  }

  /** Post a closing marker and drop the thread so the next message starts fresh. */
  async closePeerThread(peerKey) {
    if (!this.enabled) return;
    const entry = this.peerThreads.get(peerKey);
    if (!entry) return;
    await this.post("⏹️ Conversation ended (sign-off)", entry.threadTs);
    this.peerThreads.delete(peerKey);
  }
}
