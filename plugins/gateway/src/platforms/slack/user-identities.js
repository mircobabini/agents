/**
 * Delegated Slack user identities (platforms.slack.user_identities).
 *
 * A deployment can give the assistant a second Slack voice: a real user
 * account that installed this same app and whose user token the gateway holds.
 * Messages posted with that token come from the account, not from the bot, so
 * people answer them in a DM with the account, where the bot is not a member.
 *
 * With the user scope `im:history` and the user event `message.im`, Slack
 * delivers those DMs to this app's connection too. This module decides, per
 * IM event, who owns the conversation:
 *
 *   - "bot": the bot's own DM (the only case that exists without identities);
 *   - "identity": the DM of a configured account, answered with its token;
 *   - "ignore": the account's own message, or a DM that belongs to neither
 *     (another user who granted the same user scopes). Those never start a turn.
 *
 * Ownership is checked once per channel with a one-message history read,
 * using the scope the feature already requires, and cached.
 *
 * In channels, people address the account the way they address anyone:
 * `<@account>`. A channel message that mentions an identity and not the bot
 * runs as that identity (it needs `channels:history` / `groups:history` to read
 * the thread and must be a member to reply). Everything else in channels stays
 * on the bot, including the identity's own messages, exactly as before.
 */

const OWNER_CACHE_LIMIT = 1000;
// "Nobody's" is cached briefly: the check that produced it may have been a
// transient failure (rate limit, network), and a real owner must win later.
const NO_OWNER_TTL_MS = 10 * 60 * 1000;

export class SlackUserIdentities {
  constructor({ identities = [], botClient, botUserId = "", createClient, workspace = "default", logger = console, now = Date.now }) {
    this.configured = identities;
    this.botClient = botClient;
    this.botUserId = botUserId;
    this.createClient = createClient;
    this.workspace = workspace;
    this.logger = logger;
    this.identities = [];
    this.owners = new Map();
    this.now = now;
  }

  get enabled() {
    return this.identities.length > 0;
  }

  /** Resolve each token's user id. A token Slack refuses is skipped, never fatal. */
  async start() {
    for (const entry of this.configured) {
      const client = this.createClient(entry.token);
      try {
        const auth = await client.auth.test();
        if (!auth?.ok || !auth.user_id || auth.bot_id) {
          this.logger.warn?.(`[slack-identities] ws=${this.workspace} skipped a user identity: token is not a user token`);
          continue;
        }
        this.identities.push({
          userId: auth.user_id,
          name: entry.name || auth.user || auth.user_id,
          token: entry.token,
          client: turnClient(client, this.botClient),
        });
        this.logger.log?.(`[slack-identities] ws=${this.workspace} user identity ready: ${auth.user_id}`);
      } catch (err) {
        this.logger.warn?.(`[slack-identities] ws=${this.workspace} skipped a user identity: ${err?.data?.error || err.message}`);
      }
    }
    return this.identities;
  }

  isIdentityUser(userId) {
    return Boolean(userId) && this.identities.some((identity) => identity.userId === userId);
  }

  /**
   * @returns {Promise<{ kind: "bot" } | { kind: "identity", identity: object } | { kind: "ignore", reason: string }>}
   */
  async route(event) {
    if (!this.enabled) return { kind: "bot" };
    if (event?.channel_type !== "im") return this.routeChannelMessage(event);
    if (this.isIdentityUser(event.user)) return { kind: "ignore", reason: "own message of a user identity" };
    const owner = await this.ownerOf(event.channel);
    if (owner === "bot") return { kind: "bot" };
    if (owner) return { kind: "identity", identity: owner };
    return { kind: "ignore", reason: "DM of neither the bot nor a user identity" };
  }

  // Only an explicit mention hands a channel message to an identity. When the
  // bot is mentioned too, the bot answers, as it always did.
  routeChannelMessage(event) {
    const text = String(event?.text || "");
    if (!text.includes("<@") || this.isIdentityUser(event?.user)) return { kind: "bot" };
    if (this.botUserId && text.includes(`<@${this.botUserId}>`)) return { kind: "bot" };
    const identity = this.identities.find((entry) => text.includes(`<@${entry.userId}>`));
    return identity ? { kind: "identity", identity } : { kind: "bot" };
  }

  async ownerOf(channel) {
    if (!channel) return null;
    const cached = this.owners.get(channel);
    if (cached && (cached.owner || this.now() - cached.at < NO_OWNER_TTL_MS)) return cached.owner;
    let owner = null;
    if (await canRead(this.botClient, channel)) {
      owner = "bot";
    } else {
      for (const identity of this.identities) {
        if (await canRead(identity.client, channel)) {
          owner = identity;
          break;
        }
      }
    }
    this.owners.delete(channel);
    if (this.owners.size >= OWNER_CACHE_LIMIT) this.owners.delete(this.owners.keys().next().value);
    this.owners.set(channel, { owner, at: this.now() });
    return owner;
  }
}

// The client a delegated turn runs with: the account's token for everything
// that happens in its DM (history, replies, reactions, uploads), the bot's for
// user lookups. Profile resolution reads the requester's email from
// users.info, and the bot holds users:read.email while the account may not.
export function turnClient(identityClient, botClient) {
  const client = Object.create(identityClient);
  client.users = botClient.users;
  return client;
}

async function canRead(client, channel) {
  try {
    const result = await client.conversations.history({ channel, limit: 1 });
    return Boolean(result?.ok);
  } catch {
    return false;
  }
}
