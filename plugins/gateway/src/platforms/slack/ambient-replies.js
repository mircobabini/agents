import { classifyAmbientMessage, classifyStaffMention } from "../../runtime/ambient-classifier.js";
import { resolveSlackUserProfile } from "../../config/resolve-profile.js";
import { countAmbientReplies, getAmbientDecision, recordAmbientDecision } from "../../history/store.js";
import { lookupUser } from "./helpers.js";

// Ambient replies: in opted-in channels, pick up top-level member questions
// that no staff member has answered after a wait, without needing a mention.
//
// deployment.local.yaml:
//   acl:
//     workspaces:
//       <ws>:
//         ambient_replies:
//           channels:                 # names or IDs; an entry may override wait_minutes
//             - help
//             - { name: bot-testing, wait_minutes: 2, staff_questions: true }  # staff posts are eligible (testing)
//             - { name: dev, quiet_wait_minutes: 2 }
//           wait_minutes: 30          # staff get this long to answer first
//           quiet_wait_minutes: 2     # shorter wait when no staff posted in the channel within staff_active_minutes
//           staff_active_minutes: 120
//           max_age_hours: 12         # never pick up anything older
//           poll_seconds: 120
//           burst_minutes: 10         # same author's back-to-back posts are one question
//           max_replies_per_hour: 6
//           classifier_model: <catalog model id>
//           product: "Acme Widgets"   # named in the classifier prompt
//           guidance: "..."           # extra classifier rules
//           reply_note: "..."         # added to the reply turn's prompt
//           staff_mention_check: true # in any channel, staff top-level posts that only mention the bot in passing get no reply
//           staff_profiles: [team]    # profiles whose members count as staff
//           staff:                    # explicit roster; `left` ends staff status for later messages
//             - { name: Pat, emails: [pat@example.com], slack_ids: [U123] }
//             - { name: Sam, slack_ids: [U456], left: 2026-01-31 }

const DEFAULTS = {
  wait_minutes: 30,
  max_age_hours: 12,
  poll_seconds: 120,
  burst_minutes: 10,
  max_replies_per_hour: 6,
  max_classifier_failures: 3,
  classifier_give_up_minutes: 30,
  staff_active_minutes: 120,
};

export const DEFAULT_REPLY_NOTE = "No staff member has answered this message yet. You are replying on your own; nobody tagged you. Answer the question directly. If it needs account access, a ticket, or a staff decision, say so briefly and that a team member can follow up.";

function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Minutes → ms; 0 is allowed (reply on the next sweep), and `false` turns an inherited quiet wait off.
function quietWait(value, fallback) {
  if (value === false) return null;
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n * 60_000 : fallback;
}

function toList(value) {
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  return value ? [String(value)] : [];
}

export function resolveAmbientConfig(deployment, workspace) {
  const cfg = deployment?.acl?.workspaces?.[workspace]?.ambient_replies;
  if (!cfg || cfg.enabled === false) return null;
  const waitMs = positive(cfg.wait_minutes, DEFAULTS.wait_minutes) * 60_000;
  const quietWaitMs = quietWait(cfg.quiet_wait_minutes, null);
  const channels = (Array.isArray(cfg.channels) ? cfg.channels : toList(cfg.channels))
    .map((entry) => (entry && typeof entry === "object"
      ? {
        name: String(entry.name || entry.id || "").replace(/^#/, ""),
        waitMs: positive(entry.wait_minutes, waitMs / 60_000) * 60_000,
        quietWaitMs: quietWait(entry.quiet_wait_minutes, quietWaitMs),
        staffQuestions: entry.staff_questions === true,
      }
      : { name: String(entry || "").replace(/^#/, ""), waitMs, quietWaitMs, staffQuestions: false }))
    .filter((entry) => entry.name);
  if (!channels.length) return null;
  return {
    channels,
    waitMs,
    maxAgeMs: positive(cfg.max_age_hours, DEFAULTS.max_age_hours) * 3_600_000,
    pollMs: positive(cfg.poll_seconds, DEFAULTS.poll_seconds) * 1000,
    burstMs: positive(cfg.burst_minutes, DEFAULTS.burst_minutes) * 60_000,
    maxRepliesPerHour: positive(cfg.max_replies_per_hour, DEFAULTS.max_replies_per_hour),
    maxClassifierFailures: positive(cfg.max_classifier_failures, DEFAULTS.max_classifier_failures),
    classifierGiveUpMs: positive(cfg.classifier_give_up_minutes, DEFAULTS.classifier_give_up_minutes) * 60_000,
    staffActiveMs: positive(cfg.staff_active_minutes, DEFAULTS.staff_active_minutes) * 60_000,
    classifierModel: cfg.classifier_model || undefined,
    product: cfg.product || "",
    guidance: cfg.guidance || "",
    replyNote: cfg.reply_note || DEFAULT_REPLY_NOTE,
    staffMentionCheck: cfg.staff_mention_check === true,
    staffTakeover: cfg.staff_takeover !== false,
    staffProfiles: toList(cfg.staff_profiles),
    staff: (Array.isArray(cfg.staff) ? cfg.staff : []).map((entry) => ({
      name: entry?.name || "",
      emails: toList(entry?.emails).map((e) => e.toLowerCase()),
      slackIds: toList(entry?.slack_ids),
      leftMs: entry?.left ? Date.parse(String(entry.left)) : null,
    })),
  };
}

export function slackTsMs(ts) {
  return Math.round(parseFloat(ts) * 1000);
}

// Staff status as of `atMs`: roster entries win (so a former staffer whose
// email still maps to a staff profile stops counting after `left`), then
// staff profiles and admins.
export function isStaffAt(config, person = {}, atMs = Date.now()) {
  const email = String(person.email || "").toLowerCase();
  const entry = config.staff.find((s) => (person.userId && s.slackIds.includes(person.userId)) || (email && s.emails.includes(email)));
  if (entry) return !(Number.isFinite(entry.leftMs) && atMs >= entry.leftMs);
  if (person.permissionLevel === "admin") return true;
  return Boolean(person.profileName && config.staffProfiles.includes(person.profileName));
}

// Returns null when the mention needs no check (feature off, or a non-staff
// author), else the classifier verdict; `reply: false` means stay quiet.
export async function checkStaffMention({ config, person, atMs, text, userName, channelName, assistantName, classify = classifyStaffMention }) {
  if (!config?.staffMentionCheck || !isStaffAt(config, person, atMs)) return null;
  return classify({ text, userName, channelName, assistantName, modelId: config.classifierModel });
}

// Plain posts, file shares and thread broadcasts; joins, topic changes and other system lines are not.
function isHumanSubtype(message) {
  return !message.subtype || message.subtype === "file_share" || message.subtype === "thread_broadcast";
}

function isTopLevelHumanMessage(message) {
  if (!message?.user || message.bot_id) return false;
  if (!isHumanSubtype(message)) return false;
  return !message.thread_ts || message.thread_ts === message.ts;
}

// Groups a channel's top-level messages (any order) into questions: one
// author's posts each within `burstMs` of the previous one form one group.
export function groupBursts(messages, burstMs) {
  const sorted = messages.filter(isTopLevelHumanMessage).sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts));
  const groups = [];
  let current = null;
  for (const message of sorted) {
    const last = current?.messages[current.messages.length - 1];
    if (last && last.user === message.user && slackTsMs(message.ts) - slackTsMs(last.ts) <= burstMs) {
      current.messages.push(message);
      continue;
    }
    current = { head: message, messages: [message] };
    groups.push(current);
  }
  return groups;
}

// SQLite CURRENT_TIMESTAMP ("YYYY-MM-DD HH:MM:SS", UTC) → ms; NaN when unreadable.
function sqliteMs(value) {
  return Date.parse(`${String(value || "").replace(" ", "T")}Z`);
}

/**
 * The part of a burst still waiting for a decision: when the head was decided by the classifier
 * under a quiet wait (which can land while the burst is open), the author's later messages form
 * a new question headed by the first one the decision didn't cover (`last_ts`, or `decided_at` on
 * older rows). Any other decision closes the whole burst. `decisionOf(ts)` reads a record.
 */
export function undecidedRemainder(group, decisionOf) {
  let current = group;
  for (;;) {
    const decision = decisionOf(current.head.ts);
    if (!decision) return current;
    if (!decision.quiet) return null;
    const coveredMs = decision.last_ts ? slackTsMs(decision.last_ts) : sqliteMs(decision.decided_at);
    const tail = current.messages.filter((m) => slackTsMs(m.ts) > coveredMs);
    if (!tail.length || tail.length === current.messages.length) return null;
    current = { head: tail[0], messages: tail };
  }
}

export function groupText(group) {
  return group.messages.map((m) => String(m.text || "").trim()).filter(Boolean).join("\n\n");
}

/**
 * Pure gate before the classifier. `people` maps user id → { userId, email,
 * profileName, permissionLevel, isBot }. Returns { action: "wait" | "skip" |
 * "classify", reason }.
 */
export function gateAmbientGroup({ group, replies = [], people = {}, config, botUserId, nowMs = Date.now(), waitMs = config.waitMs, quietWaitMs = null, staffActive = true, staffQuestions = false }) {
  const headMs = slackTsMs(group.head.ts);
  const lastMs = slackTsMs(group.messages[group.messages.length - 1].ts);
  if (nowMs - headMs > config.maxAgeMs) return { action: "skip", reason: "too_old" };
  if (botUserId && group.messages.some((m) => String(m.text || "").includes(`<@${botUserId}>`))) {
    return { action: "skip", reason: "mentioned" };
  }
  const author = people[group.head.user] || { userId: group.head.user };
  if (author.isBot) return { action: "skip", reason: "bot_author" };
  if (!staffQuestions && isStaffAt(config, author, headMs)) return { action: "skip", reason: "staff_author" };
  if (replies.some((r) => r.bot_id || (botUserId && r.user === botUserId))) return { action: "skip", reason: "bot_replied" };
  const staffReply = replies.find((r) => r.user && isStaffAt(config, people[r.user] || { userId: r.user }, slackTsMs(r.ts)));
  if (staffReply) return { action: "skip", reason: "staff_replied" };
  const quiet = quietWaitMs !== null && !staffActive;
  if (nowMs - lastMs < (quiet ? quietWaitMs : waitMs)) return { action: "wait", reason: "waiting_for_staff" };
  return { action: "classify", reason: quiet ? "unanswered_quiet" : "unanswered" };
}

/**
 * Whether a staff member posted in the channel within `config.staffActiveMs` of `nowMs`: a
 * top-level post or a thread reply among `replies`. A Slack thread whose `reply_users` include
 * staff and whose `latest_reply` is recent is read with `fetchReplies(ts, latestReply)` to check the
 * real reply times, at most `maxThreadReads` threads; past that cap the channel counts as active.
 * `exclude` holds message ts values to ignore. A failed lookup counts as staff (the longer wait).
 */
export async function isChannelStaffActive({ config, messages = [], replies = [], personOf, fetchReplies, exclude = new Set(), nowMs = Date.now(), logger = console, maxThreadReads = 5 }) {
  const sinceMs = nowMs - config.staffActiveMs;
  const staffCache = new Map();
  const isStaff = async (userId, atMs) => {
    const cacheKey = `${userId}:${atMs}`;
    if (staffCache.has(cacheKey)) return staffCache.get(cacheKey);
    let result;
    try {
      result = isStaffAt(config, await personOf(userId), atMs);
    } catch (error) {
      logger.warn?.(`[ambient] staff lookup failed user=${userId}; treating as staff: ${error.message}`);
      result = true;
    }
    staffCache.set(cacheKey, result);
    return result;
  };
  const recentHuman = (m) => m?.user && !m.bot_id && !exclude.has(m.ts) && isHumanSubtype(m) && slackTsMs(m.ts) >= sinceMs;
  for (const m of [...messages, ...replies]) {
    if (recentHuman(m) && await isStaff(m.user, slackTsMs(m.ts))) return true;
  }
  if (!fetchReplies) return false;
  let reads = 0;
  for (const m of messages) {
    if (!Array.isArray(m?.reply_users) || !m.latest_reply || slackTsMs(m.latest_reply) < sinceMs) continue;
    let listed = false;
    for (const userId of m.reply_users) {
      if (await isStaff(userId, slackTsMs(m.latest_reply))) { listed = true; break; }
    }
    if (!listed) continue;
    if (reads >= maxThreadReads) {
      logger.warn?.(`[ambient] staff check hit ${maxThreadReads} thread reads; treating channel as staff active`);
      return true;
    }
    reads += 1;
    let thread = [];
    try {
      thread = await fetchReplies(m.ts, m.latest_reply);
    } catch (error) {
      logger.warn?.(`[ambient] thread read failed ts=${m.ts}; treating as staff active: ${error.message}`);
      return true;
    }
    for (const r of thread) {
      if (r.ts !== m.ts && recentHuman(r) && await isStaff(r.user, slackTsMs(r.ts))) return true;
    }
  }
  return false;
}

export class SlackAmbientResponder {
  constructor({ deployment, workspace, client, botUserId, logger = console, onReply, classify = classifyAmbientMessage, now = () => Date.now(), resolveProfile = resolveSlackUserProfile }) {
    this.resolveProfile = resolveProfile;
    this.deployment = deployment;
    this.workspace = workspace;
    this.client = client;
    this.botUserId = botUserId;
    this.logger = logger;
    this.onReply = onReply;
    this.classify = classify;
    this.now = now;
    this.config = resolveAmbientConfig(deployment, workspace);
    this.timer = null;
    this.running = false;
    this.channelCache = null;
    this.people = new Map();
    // Classifier failures per message, so one that keeps failing is given up on.
    this.failures = new Map();
    // Threads read for the staff check, keyed by channel, ts and latest_reply, so unchanged threads aren't re-read.
    this.threadCache = new Map();
  }

  get dbPath() {
    return this.deployment.history?.db_path;
  }

  start() {
    if (!this.config || this.timer) return;
    const watched = this.config.channels.map((c) => `${c.name}(${c.waitMs / 60000}m${c.quietWaitMs !== null ? `/quiet ${c.quietWaitMs / 60000}m` : ""})`).join(",");
    this.logger.log(`[ambient] watching ws=${this.workspace} channels=${watched}`);
    const tick = async () => {
      try {
        await this.sweep();
      } catch (error) {
        this.logger.warn?.(`[ambient] sweep failed ws=${this.workspace}: ${error.message}`);
      }
    };
    this.timer = setInterval(tick, this.config.pollMs);
    this.timer.unref?.();
    setTimeout(tick, 5000).unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async resolveChannels() {
    if (this.channelCache) return this.channelCache;
    const wanted = new Map(this.config.channels.map((c) => [c.name, c]));
    const found = [];
    let cursor;
    do {
      const res = await this.client.conversations.list({ types: "public_channel,private_channel", exclude_archived: true, limit: 1000, cursor });
      for (const channel of res.channels || []) {
        if (!wanted.has(channel.id) && !wanted.has(channel.name)) continue;
        if (!channel.is_member) {
          this.logger.warn?.(`[ambient] not a member of #${channel.name}; invite the bot to watch it`);
          continue;
        }
        const entry = wanted.get(channel.id) || wanted.get(channel.name);
        found.push({ id: channel.id, name: channel.name, isPrivate: Boolean(channel.is_private), waitMs: entry.waitMs, quietWaitMs: entry.quietWaitMs ?? null, staffQuestions: entry.staffQuestions });
      }
      cursor = res.response_metadata?.next_cursor;
    } while (cursor);
    this.channelCache = found;
    return found;
  }

  async person(userId) {
    if (this.people.has(userId)) return this.people.get(userId);
    const user = await lookupUser(this.client, userId);
    const resolution = this.resolveProfile(this.deployment, user, { workspace: this.workspace });
    const person = {
      userId,
      name: user.name,
      email: user.email,
      isBot: user.isBot,
      profileName: resolution.profileName,
      permissionLevel: resolution.permissionLevel,
    };
    this.people.set(userId, person);
    return person;
  }

  // Every page of a thread (up to 10), oldest first, so a recent reply in a long thread is seen.
  async readThread(channelId, ts) {
    const out = [];
    let cursor;
    for (let page = 0; page < 10; page += 1) {
      const res = await this.client.conversations.replies({ channel: channelId, ts, limit: 200, cursor });
      out.push(...(res.messages || []));
      cursor = res.response_metadata?.next_cursor;
      if (!cursor) break;
    }
    return out;
  }

  async cachedThread(channelId, ts, latestReply) {
    const key = `${channelId}:${ts}:${latestReply || ""}`;
    if (this.threadCache.has(key)) return this.threadCache.get(key);
    const thread = await this.readThread(channelId, ts);
    this.threadCache.set(key, thread);
    while (this.threadCache.size > 200) this.threadCache.delete(this.threadCache.keys().next().value);
    return thread;
  }

  async sweep() {
    if (this.running || !this.config) return;
    this.running = true;
    try {
      for (const channel of await this.resolveChannels()) {
        await this.sweepChannel(channel);
      }
    } finally {
      this.running = false;
      // Roster changes (new staff, profile edits) take effect on the next sweep.
      this.people.clear();
      const cutoffMs = this.now() - this.config.maxAgeMs;
      for (const [key, entry] of this.failures) {
        if (entry.tsMs < cutoffMs) this.failures.delete(key);
      }
    }
  }

  async sweepChannel(channel) {
    const nowMs = this.now();
    const oldest = ((nowMs - this.config.maxAgeMs) / 1000).toFixed(6);
    const history = await this.client.conversations.history({ channel: channel.id, oldest, limit: 200 });
    const groups = groupBursts(history.messages || [], this.config.burstMs);
    // Read every undecided question's thread first, so staff replies anywhere in them count as staff activity.
    const pending = [];
    const keyOf = (messageTs) => ({ dbPath: this.dbPath, workspace: this.workspace, channelId: channel.id, messageTs });
    for (const burst of groups) {
      const group = undecidedRemainder(burst, (messageTs) => getAmbientDecision(keyOf(messageTs)));
      if (!group) continue;
      const key = keyOf(group.head.ts);
      const replies = [];
      for (const message of group.messages) {
        if (!message.reply_count) continue;
        const res = await this.client.conversations.replies({ channel: channel.id, ts: message.ts, limit: 100 });
        replies.push(...(res.messages || []).filter((m) => m.ts !== message.ts));
      }
      pending.push({ group, key, replies });
    }
    const staffActive = channel.quietWaitMs === null || channel.quietWaitMs === undefined || !pending.length
      ? true
      : await isChannelStaffActive({
        config: this.config,
        messages: history.messages || [],
        replies: pending.flatMap((p) => p.replies),
        personOf: (userId) => this.person(userId),
        fetchReplies: (ts, latestReply) => this.cachedThread(channel.id, ts, latestReply),
        // A staff test question in a staff_questions channel must not count as staff activity.
        exclude: channel.staffQuestions ? new Set(pending.flatMap((p) => p.group.messages.map((m) => m.ts))) : new Set(),
        nowMs,
        logger: this.logger,
      });
    for (const { group, key, replies } of pending) {
      const people = {};
      for (const userId of new Set([group.head.user, ...replies.map((r) => r.user)].filter(Boolean))) {
        people[userId] = await this.person(userId);
      }

      const gate = gateAmbientGroup({ group, replies, people, config: this.config, botUserId: this.botUserId, nowMs, waitMs: channel.waitMs, quietWaitMs: channel.quietWaitMs ?? null, staffActive, staffQuestions: channel.staffQuestions });
      if (gate.action === "wait") continue;
      if (gate.action === "skip") {
        recordAmbientDecision({ ...key, decision: "skip", category: gate.reason, reason: gate.reason });
        continue;
      }

      const sinceIso = new Date(nowMs - 3_600_000).toISOString();
      if (countAmbientReplies({ dbPath: this.dbPath, workspace: this.workspace, sinceIso }) >= this.config.maxRepliesPerHour) {
        this.logger.log(`[ambient] hourly cap reached ws=${this.workspace}; leaving ${channel.name}:${group.head.ts} for the next sweep`);
        return;
      }

      const headMs = slackTsMs(group.head.ts);
      const prior = (history.messages || [])
        .filter((m) => m.user === group.head.user && isTopLevelHumanMessage(m) && slackTsMs(m.ts) < headMs && headMs - slackTsMs(m.ts) <= 2 * 3_600_000)
        .sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts));
      const verdict = await this.classify({
        question: { text: groupText(group), userName: people[group.head.user]?.name },
        replies: replies.map((r) => ({ text: r.text, isAuthor: r.user === group.head.user })),
        priorFromAuthor: prior,
        channelName: channel.name,
        assistantName: this.deployment.identity?.assistant_name,
        product: this.config.product,
        extraGuidance: this.config.guidance,
        modelId: this.config.classifierModel,
      });
      // A failed classifier call is retried next sweep. After maxClassifierFailures
      // failures spanning classifierGiveUpMs it is recorded as a skip, so a short
      // outage delays questions instead of dropping them.
      const failureKey = `${channel.id}:${group.head.ts}`;
      if (verdict.category === "error") {
        const prior = this.failures.get(failureKey);
        const entry = { count: (prior?.count || 0) + 1, tsMs: slackTsMs(group.head.ts), firstFailMs: prior?.firstFailMs ?? nowMs };
        const failures = entry.count;
        this.logger.warn?.(`[ambient] ${verdict.reason} ws=${this.workspace} ${channel.name}:${group.head.ts} failures=${failures}`);
        if (failures < this.config.maxClassifierFailures || nowMs - entry.firstFailMs < this.config.classifierGiveUpMs) {
          this.failures.set(failureKey, entry);
          continue;
        }
        const reason = `gave up after ${failures} failures: ${verdict.reason}`.slice(0, 200);
        // Keep counting if the give-up can't be stored, so the next sweep tries to record it again.
        if (!recordAmbientDecision({ ...key, decision: "skip", category: "classifier_error", reason })) {
          this.failures.set(failureKey, entry);
          continue;
        }
        this.failures.delete(failureKey);
        this.logger.log(`[ambient] skip ws=${this.workspace} #${channel.name} ts=${group.head.ts} category=classifier_error reason=${JSON.stringify(reason)}`);
        continue;
      }
      this.failures.delete(failureKey);
      const decision = verdict.reply ? "reply" : "skip";
      const lastTs = group.messages[group.messages.length - 1].ts;
      if (!recordAmbientDecision({ ...key, decision, category: verdict.category, reason: verdict.reason, quiet: gate.reason === "unanswered_quiet", lastTs })) continue;
      this.logger.log(`[ambient] ${decision} ws=${this.workspace} #${channel.name} ts=${group.head.ts} category=${verdict.category}${gate.reason === "unanswered_quiet" ? " quiet=1" : ""} reason=${JSON.stringify(verdict.reason)}`);
      if (verdict.reply) {
        await this.onReply({ channel, group, text: groupText(group), verdict, replyNote: this.config.replyNote });
      }
    }
  }
}
