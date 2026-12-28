import { AUTO_CLASSIFIER_MODEL_ID } from "../../providers/catalog.js";
import { sanitizeForTrace } from "../../history/tool-trace.js";
import { getTemporalContext } from "../time-context.js";
import { clip, generateCheapText } from "./progress.js";
import { getWatchdogAsks } from "./registry.js";
import { usesStandardMarkdown } from "../platform-format.js";

/**
 * Loop watchdog for long background skill jobs.
 *
 * A skill opts in with frontmatter `watchdog: true` (optional `max_timeout: <min>`,
 * default 120). Its hard cap becomes max_timeout instead of `timeout`, and every
 * `interval_min` after `start_after_min` the runner checks the claude worker's
 * transcript (fed by progress.js, no extra file reads):
 *   1. Deterministic signals: the same call + same result repeating, the same
 *      error repeating, a silent transcript with nothing running, or many tool
 *      calls with no edits and no narration. No signal = progressing, no model call.
 *   2. On a signal, the cheap classifier model gets a compact digest and returns
 *      {verdict, confidence, reason, evidence}. Failure or timeout = progressing.
 *   3. looping/stalled at >= min_confidence: post a thread reply asking the
 *      requester whether to keep going; no answer within grace_min stops the job.
 * A long-running command in flight (a bench, an `until … sleep` wait) is never
 * flagged as stalled; the hard cap still bounds it.
 *
 * Deployment config (all optional):
 *   skills:
 *     watchdog:
 *       enabled: true          # false = watchdog skills fall back to their `timeout`
 *       model: <catalog id>    # default: the cheap classifier model; off = deterministic only
 *       max_timeout_min: 120   # hard cap for skills without max_timeout (5-480)
 *       start_after_min: 15
 *       interval_min: 5
 *       grace_min: 5           # how long the ask waits before stopping
 *       backoff_min: 30        # no re-ask after "keep going" unless a new kind of signal shows up
 *       stall_min: 20          # silent transcript with nothing running
 *       quiet_min: 30          # window for "busy with no edits and no narration"
 *       min_confidence: 0.8
 *
 * Data boundary: unlike progress summaries, the digest includes truncated,
 * secret-scrubbed tool args and results, sent to the classifier model.
 */

const MIN = 60_000;
const MAX_CALLS = 40;
const DIGEST_CALLS = 30;
const MAX_TEXTS = 5;
const MAX_NOTES = 5;
const MAX_OPEN = 20;
const REPEAT_CALL_MIN = 6;
// Deliberate wait-polls (`sleep 60; tail log`) repeat by design, so they need twice as many.
const REPEAT_POLL_MIN = 12;
const POLL_PATTERN = /\b(sleep|wait|until|watch|tail -f)\b/;
const REPEAT_ERROR_MIN = 4;
const STRONG_REPEAT_CALL = 10;
const STRONG_REPEAT_ERROR = 6;
const QUIET_MIN_CALLS = 15;
const DIGEST_MAX_CHARS = 7000;
const EVIDENCE_MAX_LINES = 10;
const CLASSIFY_TIMEOUT_MS = 15_000;
const CONSUMED_MAX = 200;
const IGNORED_TOOLS = new Set(["TodoWrite", "ToolSearch", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);
const WRITE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const VERDICTS = new Set(["progressing", "looping", "stalled", "stuck_waiting"]);
const ACTIONABLE = new Set(["looping", "stalled"]);

const KEEP_EMOJI = new Set(["white_check_mark", "heavy_check_mark", "ballot_box_with_check", "+1", "thumbsup", "thumbs_up"]);
const STOP_EMOJI = new Set(["octagonal_sign", "stop_sign", "no_entry", "x", "-1", "thumbsdown", "thumbs_down"]);

const CLASSIFY_SYSTEM = "You supervise an autonomous background coding agent and decide whether it is stuck. "
  + "You get the task, elapsed time, its progress log, its recent tool calls with truncated results, its recent messages, and deterministic signals that triggered this check. "
  + "Verdicts: progressing = doing varied work or waiting on something that is advancing (polling a running job whose output changes, background notifications arriving, files being written); "
  + "looping = repeating the same actions or hitting the same error without new information or a changed approach; "
  + "stalled = no activity at all with nothing running; "
  + "stuck_waiting = waiting on a long command or job that may not be advancing. "
  + "Long waits on benchmarks, builds, or test suites are normal and are NOT loops; retries that change something are NOT loops. "
  + "When unsure, answer progressing. Reply with JSON only: "
  + "{\"verdict\":\"progressing|looping|stalled|stuck_waiting\",\"confidence\":0.0-1.0,\"reason\":\"<12 words, plain>\",\"evidence\":\"<short verbatim excerpt from the input>\"}";

function truthy(value) {
  return value === true || ["true", "yes", "on", "1"].includes(String(value ?? "").trim().toLowerCase());
}

function bounded(value, fallback, lo, hi) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : fallback;
}

/** True when the skill asked for the watchdog, whether or not this deployment/worker can run it. */
export function wantsWatchdog(frontmatter = {}) {
  return truthy(frontmatter?.watchdog);
}

/** Resolved watchdog settings, or null when the skill or deployment doesn't use one. */
export function watchdogSettings({ deployment, frontmatter = {}, workerKind = "local-claude" } = {}) {
  if (!wantsWatchdog(frontmatter)) return null;
  const raw = deployment?.skills?.watchdog || {};
  if (raw.enabled === false || String(raw.enabled ?? "").trim().toLowerCase() === "false") return null;
  // These workers write no claude transcript, so there is nothing to watch.
  if (workerKind === "exec" || workerKind === "api") return null;
  const model = raw.model;
  const off = model === false || ["off", "none", "false"].includes(String(model ?? "").trim().toLowerCase());
  return {
    maxTimeoutMs: bounded(frontmatter.max_timeout ?? raw.max_timeout_min, 120, 5, 480) * MIN,
    startAfterMs: bounded(raw.start_after_min, 15, 1, 240) * MIN,
    intervalMs: bounded(raw.interval_min, 5, 1, 60) * MIN,
    graceMs: bounded(raw.grace_min, 5, 1, 60) * MIN,
    backoffMs: bounded(raw.backoff_min, 30, 5, 240) * MIN,
    stallMs: bounded(raw.stall_min, 20, 5, 240) * MIN,
    quietMs: bounded(raw.quiet_min, 30, 10, 240) * MIN,
    minConfidence: bounded(raw.min_confidence, 0.8, 0.5, 1),
    model: off ? null : (model ? String(model) : AUTO_CLASSIFIER_MODEL_ID),
  };
}

// --- Transcript observation --------------------------------------------------

export function createWatchState({ startedAt = Date.now() } = {}) {
  return {
    startedAt, seenLines: 0, lastLineAt: null, lastTextAt: null, lastWriteAt: null,
    calls: [], open: new Map(), texts: [], notes: [],
  };
}

function recordTime(rec, now) {
  const t = Date.parse(rec?.timestamp);
  return Number.isFinite(t) ? t : now;
}

function stableJson(value) {
  try {
    return JSON.stringify(value, value && typeof value === "object" ? Object.keys(value).sort() : undefined);
  } catch {
    return String(value);
  }
}

function argSummary(name, input = {}) {
  if (name === "Bash") return String(input.command || "");
  const primary = input.file_path || input.notebook_path || input.path || input.pattern || input.url || input.query || input.description || input.prompt;
  return primary ? String(primary) : stableJson(input);
}

function resultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b === "string" ? b : b?.type === "text" ? b.text : "")).filter(Boolean).join("\n");
  }
  return content == null ? "" : stableJson(content);
}

function observeAssistant(watch, rec, at) {
  const content = rec.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type === "text" && String(block.text || "").trim()) {
      watch.texts.push({ at, text: clip(block.text, 400) });
      if (watch.texts.length > MAX_TEXTS) watch.texts.shift();
      watch.lastTextAt = at;
    } else if (block?.type === "tool_use" && block.name && !IGNORED_TOOLS.has(block.name)) {
      const call = {
        id: block.id || null, name: block.name, at,
        args: clip(argSummary(block.name, block.input || {}), 600),
        key: `${block.name}:${stableJson(block.input || {}).slice(0, 2000)}`,
        result: null, error: false, doneAt: null,
      };
      watch.calls.push(call);
      if (watch.calls.length > MAX_CALLS) watch.calls.shift();
      if (call.id) {
        watch.open.set(call.id, call);
        if (watch.open.size > MAX_OPEN) watch.open.delete(watch.open.keys().next().value);
      }
      if (WRITE_TOOLS.has(block.name)) watch.lastWriteAt = at;
    }
  }
}

function observeResults(watch, rec, at) {
  const content = rec.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type !== "tool_result" || !block.tool_use_id) continue;
    const call = watch.open.get(block.tool_use_id);
    if (!call) continue;
    watch.open.delete(block.tool_use_id);
    call.result = String(resultText(block.content)).slice(0, 1200);
    call.error = Boolean(block.is_error);
    call.doneAt = at;
  }
}

// Background-task notifications (Monitor events, finished background commands) show a wait is advancing.
function observeNote(watch, content, at) {
  const text = String(content);
  const summary = text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1];
  const event = text.match(/<event>([\s\S]*?)<\/event>/)?.[1] || text.match(/<status>([\s\S]*?)<\/status>/)?.[1];
  const line = clip([summary, event].filter(Boolean).join(": ") || text, 200);
  if (!line) return;
  watch.notes.push({ at, text: line });
  if (watch.notes.length > MAX_NOTES) watch.notes.shift();
}

/** Feed raw transcript JSONL lines into the watch state. Record timestamps win over `now`. */
export function observeTranscriptLines(watch, lines = [], now = Date.now()) {
  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const at = recordTime(rec, now);
    watch.seenLines += 1;
    watch.lastLineAt = watch.lastLineAt == null ? at : Math.max(watch.lastLineAt, at);
    if (rec?.isSidechain) continue;
    if (rec?.type === "assistant") observeAssistant(watch, rec, at);
    else if (rec?.type === "user") observeResults(watch, rec, at);
    else if (rec?.type === "queue-operation" && rec.operation === "enqueue" && rec.content) observeNote(watch, rec.content, at);
  }
}

// --- Signals -------------------------------------------------------------------

function normalized(text, max = 500) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function topGroup(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key) || { count: 0, item };
    group.count += 1;
    group.item = item;
    groups.set(key, group);
  }
  let best = null;
  for (const group of groups.values()) if (!best || group.count > best.count) best = group;
  return best;
}

/** Deterministic loop/stall signals at `now`. `flagged` gates the classifier. */
export function computeSignals(watch, settings, now = Date.now()) {
  const resolved = watch.calls.filter((c) => c.doneAt != null).slice(-DIGEST_CALLS);
  const repeat = topGroup(resolved, (c) => `${c.key}\u0000${normalized(c.result)}`);
  const repeatMin = repeat && POLL_PATTERN.test(repeat.item.args) ? REPEAT_POLL_MIN : REPEAT_CALL_MIN;
  const errors = topGroup(resolved.filter((c) => c.error && normalized(c.result)), (c) => normalized(c.result, 300));
  const inFlight = [...watch.open.values()].sort((a, b) => b.at - a.at)[0] || null;
  const quietMs = watch.lastLineAt == null ? null : now - watch.lastLineAt;
  const windowStart = now - settings.quietMs;
  const callsInWindow = watch.calls.filter((c) => c.at >= windowStart).length;
  const signals = {
    repeatCall: repeat && repeat.count >= repeatMin ? { count: repeat.count, call: repeat.item } : null,
    repeatError: errors && errors.count >= REPEAT_ERROR_MIN ? { count: errors.count, call: errors.item } : null,
    stalled: watch.seenLines > 0 && !inFlight && quietMs != null && quietMs >= settings.stallMs ? { quietMs } : null,
    busyNoOutput: now - watch.startedAt >= settings.quietMs && callsInWindow >= QUIET_MIN_CALLS
      && (watch.lastWriteAt ?? 0) < windowStart && (watch.lastTextAt ?? 0) < windowStart
      ? { calls: callsInWindow } : null,
    inFlight: inFlight ? { name: inFlight.name, args: inFlight.args, runningMs: now - inFlight.at } : null,
    quietMs,
  };
  signals.flagged = Boolean(signals.repeatCall || signals.repeatError || signals.stalled || signals.busyNoOutput);
  // Loop-ish signals are one kind; a stall is another.
  signals.kinds = [
    ...(signals.repeatCall || signals.repeatError || signals.busyNoOutput ? ["loop"] : []),
    ...(signals.stalled ? ["stall"] : []),
  ];
  signals.strong = Boolean((signals.repeatCall?.count || 0) >= STRONG_REPEAT_CALL
    || (signals.repeatError?.count || 0) >= STRONG_REPEAT_ERROR
    || (signals.stalled && signals.stalled.quietMs >= 2 * settings.stallMs));
  return signals;
}

export function describeSignals(signals) {
  const parts = [];
  if (signals.repeatCall) parts.push(`the same \`${signals.repeatCall.call.name}\` call ran ${signals.repeatCall.count} times with the same result`);
  if (signals.repeatError) parts.push(`the same error came back ${signals.repeatError.count} times`);
  if (signals.stalled) parts.push(`no activity for ${Math.round(signals.stalled.quietMs / MIN)} min with nothing running`);
  if (signals.busyNoOutput) parts.push(`${signals.busyNoOutput.calls} tool calls with no edits or messages in the last stretch`);
  return parts.join("; ");
}

function signalTag(signals) {
  return [
    `repeat=${signals.repeatCall?.count || 0}`,
    `error=${signals.repeatError?.count || 0}`,
    `stall=${signals.stalled ? Math.round(signals.stalled.quietMs / MIN) : 0}m`,
    `busy=${signals.busyNoOutput?.calls || 0}`,
    `inflight=${signals.inFlight ? `${signals.inFlight.name}:${Math.round(signals.inFlight.runningMs / MIN)}m` : "none"}`,
  ].join(" ");
}

/** Model-free verdict: only strong signals count as looping/stalled. */
export function deterministicVerdict(signals) {
  if (!signals.flagged) return { verdict: "progressing", confidence: 0.5, reason: "no loop signals", evidence: "", source: "signals" };
  if (!signals.strong) return { verdict: "progressing", confidence: 0.5, reason: describeSignals(signals), evidence: "", source: "signals" };
  return {
    verdict: signals.stalled && !signals.repeatCall && !signals.repeatError ? "stalled" : "looping",
    confidence: 0.9, reason: describeSignals(signals), evidence: "", source: "signals",
  };
}

// --- Digest + classifier ---------------------------------------------------------

function minuteMark(at, startedAt) {
  return `${Math.max(0, Math.round((at - startedAt) / MIN))}m`;
}

function scrub(text, max) {
  return clip(sanitizeForTrace(String(text ?? ""), max * 2), max);
}

function callLine(call, startedAt, { argChars = 160, resultChars = 160 } = {}) {
  const head = `[${minuteMark(call.at, startedAt)}] ${call.name}: ${scrub(call.args, argChars)}`;
  if (call.doneAt == null) return `${head} → (still running)`;
  return `${head} → ${call.error ? "ERROR " : ""}${scrub(call.result, resultChars) || "(no output)"}`;
}

/** Compact, scrubbed digest of the job for the classifier; the oldest tool calls go first when it runs long. */
export function buildWatchDigest({ watch, signals, task = "", skillName = "", now = Date.now(), maxTimeoutMs = 0, progressLines = [] }) {
  const s = watch.startedAt;
  const head = [
    `Skill: ${skillName}. Elapsed: ${Math.round((now - s) / MIN)} min of a ${Math.round(maxTimeoutMs / MIN)} min cap.`,
    `Task: ${scrub(task, 600) || "(none given)"}`,
    `Transcript last grew ${signals.quietMs == null ? "never" : `${Math.round(signals.quietMs / MIN)} min ago`}. `
      + `In-flight tool call: ${signals.inFlight ? `${signals.inFlight.name} running ${Math.round(signals.inFlight.runningMs / MIN)} min: ${scrub(signals.inFlight.args, 200)}` : "none"}.`,
    `Signals that triggered this check: ${describeSignals(signals) || "none"}.`,
    "",
    "Progress log:",
    ...(progressLines.length ? progressLines.map((l) => `- ${minuteMark(l.at, s)}: ${clip(l.text, 150)}`) : ["- (none)"]),
    "",
    "Recent background notifications:",
    ...(watch.notes.length ? watch.notes.map((n) => `- [${minuteMark(n.at, s)}] ${scrub(n.text, 200)}`) : ["- (none)"]),
    "",
    "Recent agent messages:",
    ...(watch.texts.length ? watch.texts.map((t) => `- [${minuteMark(t.at, s)}] ${scrub(t.text, 300)}`) : ["- (none)"]),
    "",
  ].join("\n");
  const calls = watch.calls.slice(-DIGEST_CALLS).map((c) => callLine(c, s));
  let budget = DIGEST_MAX_CHARS - head.length - 60;
  const kept = [];
  for (let i = calls.length - 1; i >= 0 && budget - calls[i].length - 1 >= 0; i -= 1) {
    kept.unshift(calls[i]);
    budget -= calls[i].length + 1;
  }
  return `${head}Last ${kept.length} tool calls (oldest first):\n${kept.join("\n")}`;
}

/** Parse the classifier's JSON reply; anything unusable is null. */
export function parseVerdict(text) {
  const match = String(text || "").match(/\{[\s\S]*\}/);
  if (!match) return null;
  let raw;
  try { raw = JSON.parse(match[0]); } catch { return null; }
  const verdict = String(raw?.verdict || "").trim().toLowerCase();
  if (!VERDICTS.has(verdict)) return null;
  const confidence = Number(raw.confidence);
  return {
    verdict,
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
    reason: clip(raw.reason, 160),
    evidence: String(raw.evidence ?? "").slice(0, 1200),
  };
}

/** Classifier verdict for a digest. Fails safe: any error or bad reply is "progressing". */
export async function classifyWatch(digest, { modelId, generate, resolveModel, timeoutMs = CLASSIFY_TIMEOUT_MS } = {}) {
  const text = await generateCheapText({
    modelId, system: CLASSIFY_SYSTEM, prompt: digest, maxOutputTokens: 300, timeoutMs, label: "watchdog classify",
    ...(generate ? { generate } : {}), ...(resolveModel ? { resolveModel } : {}),
  });
  const parsed = text == null ? null : parseVerdict(text);
  if (!parsed) return { verdict: "progressing", confidence: 0, reason: "classifier unavailable", evidence: "", source: "fail-safe" };
  return { ...parsed, source: "model" };
}

// --- Ask / reply ----------------------------------------------------------------

/** Up to 10 lines of evidence: the model's excerpt only when it appears verbatim in the digest. */
export function evidenceFor({ watch, signals, verdict, digest = "" }) {
  const flat = (t) => String(t || "").replace(/\s+/g, " ").trim();
  const modelEvidence = flat(verdict?.evidence);
  if (modelEvidence && modelEvidence.length >= 12 && flat(digest).includes(modelEvidence)) {
    return String(verdict.evidence).split("\n").map((l) => clip(l, 160)).filter(Boolean).slice(0, EVIDENCE_MAX_LINES);
  }
  const s = watch.startedAt;
  const focus = signals.repeatError?.call || signals.repeatCall?.call;
  if (focus) {
    const lines = [callLine(focus, s, { argChars: 200, resultChars: 0 }).replace(/ → .*$/, "")];
    for (const l of scrub(focus.result, 900).split(/(?<=[.;:])\s+/).slice(0, 4)) if (l) lines.push(clip(l, 160));
    lines.push(`(×${(signals.repeatError || signals.repeatCall).count} in the last ${DIGEST_CALLS} calls)`);
    return lines.slice(0, EVIDENCE_MAX_LINES);
  }
  return watch.calls.slice(-8).map((c) => clip(callLine(c, s, { argChars: 80, resultChars: 70 }), 160));
}

function escapeSlack(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatClock(at, { timeZone = null, deployment = null } = {}) {
  let zone = "UTC";
  try { zone = getTemporalContext({ context: { timeZone }, config: deployment }).timeZone || "UTC"; } catch { /* default */ }
  try {
    return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: zone, timeZoneName: "short" }).format(new Date(at));
  } catch {
    return new Date(at).toISOString().slice(11, 16) + " UTC";
  }
}

/** The thread reply that asks the requester whether to let the job keep running. */
export function formatAsk({ skillName, userId, platform = "slack", verdict, reason, evidence = [], elapsedMin, stopAt, graceMin }) {
  const discord = usesStandardMarkdown(platform);
  const what = verdict === "stalled" ? "might be stuck" : "might be in a loop";
  const body = evidence.map((l) => String(l).replace(/```/g, "'''")).join("\n");
  const block = body ? `\n\`\`\`\n${discord ? body : escapeSlack(body)}\n\`\`\`` : "";
  const b = discord ? "**" : "*";
  const keep = discord ? "✅" : ":white_check_mark:";
  const stop = discord ? "🛑" : ":octagonal_sign:";
  const who = userId ? `<@${userId}> ` : "";
  const why = discord ? reason : escapeSlack(reason);
  return [
    `${who}Looks like \`${skillName}\` ${what} after ${elapsedMin} min (${why}). Recent output:${block}`,
    `Should I let it run? Reply ${b}keep going${b} (or react ${keep}) to continue, ${b}stop${b} (or ${stop}) to stop now. `
      + `I'll stop it at ${stopAt} (${graceMin} min) if I don't hear back.`,
  ].join("\n");
}

/** "keep" | "stop" | null for a short text reply to an ask. */
export function matchReplyIntent(text) {
  const t = String(text || "")
    .replace(/<@[!&]?[\w]+>/g, " ")
    .replace(/[’]/g, "'")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'✅🛑]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t || t.length > 80) return null;
  if (/\b(keep (going|running|it (going|running))|let it (run|go|finish|keep going|continue)|don't stop|dont stop|do not stop|carry on|continue)\b/.test(t)) return "keep";
  if (/^(please )?(stop|kill|cancel|abort|halt|end)\b/.test(t) || /\b(stop (it|now|the job|this)|kill it|cancel it)\b/.test(t)) return "stop";
  if (/^(yes|yep|yeah|yup|y|sure|ok|okay|go|go ahead|fine)$/.test(t) || t === "✅") return "keep";
  if (/^(no|nope|n|nah)$/.test(t) || t === "🛑") return "stop";
  return null;
}

export function reactionIntent(emoji) {
  const base = String(emoji || "").split("::")[0];
  if (KEEP_EMOJI.has(base)) return "keep";
  if (STOP_EMOJI.has(base)) return "stop";
  return null;
}

// Replies already handled here; thread watchers skip them so they never become chat turns.
const consumed = new Set();

function markConsumed(ts) {
  if (!ts) return;
  consumed.add(String(ts));
  if (consumed.size > CONSUMED_MAX) consumed.delete(consumed.values().next().value);
}

export function isWatchdogReplyConsumed(ts) {
  return Boolean(ts) && consumed.has(String(ts));
}

function findAskForThread(channelId, threadTs) {
  let found = null;
  for (const controller of getWatchdogAsks().values()) {
    if (controller.matchesThread(channelId, threadTs) && (!found || controller.ask.postedAt > found.ask.postedAt)) found = controller;
  }
  return found;
}

/**
 * A thread reply to a pending ask. Returns true when it was handled (the caller
 * must not run it as a chat turn). Only the requester or an admin can answer.
 */
export async function handleWatchdogReply({ channelId, threadTs = null, userId, text, ts = null, isAdmin = null } = {}) {
  try {
    if (!userId || !text) return false;
    if (isWatchdogReplyConsumed(ts)) return true;
    const controller = findAskForThread(channelId, threadTs);
    if (!controller) return false;
    const action = matchReplyIntent(text);
    if (!action) return false;
    const allowed = userId === controller.job.userId || (typeof isAdmin === "function" && await isAdmin());
    if (!allowed) return false;
    markConsumed(ts);
    await controller.resolve(action, { by: userId, source: "reply" });
    return true;
  } catch (err) {
    console.warn(`[skills] watchdog reply failed: ${err.message}`);
    return false;
  }
}

/** A reaction on an ask message. Same rules as text replies. */
export async function handleWatchdogReaction({ ackTs, userId, emoji, isAdmin = null } = {}) {
  const controller = getWatchdogAsks().get(ackTs);
  if (!controller) return false;
  const action = reactionIntent(emoji);
  if (!action) return false;
  const allowed = userId === controller.job.userId || (typeof isAdmin === "function" && await isAdmin());
  if (!allowed) return false;
  await controller.resolve(action, { by: userId, source: "reaction" });
  return true;
}

// --- Controller ------------------------------------------------------------------

/**
 * Per-job watchdog. `post`/`update` write to the job's thread, `stop` ends the
 * worker; `now`/`setTimer`/`clearTimer`/`classify` are injectable for tests.
 */
export function createWatchdog({
  job, settings, post, update = async () => {}, stop,
  progressLines = () => [], now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  classify = classifyWatch, log = console.log,
}) {
  const watch = createWatchState({ startedAt: job.startedAt });
  let nextCheckAt = job.startedAt + settings.startAfterMs;
  let backoffUntil = 0;
  let backoffKinds = [];
  let lastSignals = null;
  let timer = null;
  let disposed = false;
  const tag = `[skills] watchdog job=${job.id} skill=${job.skillName}`;
  const clock = (at) => formatClock(at, { timeZone: job.timeZone, deployment: job.deployment });
  const elapsedMin = () => Math.round((now() - job.startedAt) / MIN);

  const controller = {
    job, watch, settings, ask: null, stopped: null, checks: 0,

    observe(lines) {
      observeTranscriptLines(watch, lines, now());
    },

    matchesThread(channelId, threadTs) {
      if (!controller.ask || channelId !== job.channelId) return false;
      const thread = threadTs || null;
      return thread === (job.threadTs || null) || thread === controller.ask.ts;
    },

    /** One scheduled check; a no-op until it is due. Never throws. */
    async check() {
      try {
        if (disposed || controller.ask || controller.stopped) return null;
        const t = now();
        if (t < nextCheckAt) return null;
        nextCheckAt = t + settings.intervalMs;
        controller.checks += 1;
        const signals = computeSignals(watch, settings, t);
        lastSignals = signals;
        if (!signals.flagged) {
          log(`${tag} check elapsed=${elapsedMin()}m verdict=progressing source=signals ${signalTag(signals)}`);
          return { verdict: "progressing", source: "signals", signals };
        }
        // Inside the "keep going" backoff only a new kind of signal (say, a stall after a loop) asks again.
        if (t < backoffUntil && signals.kinds.every((k) => backoffKinds.includes(k))) {
          log(`${tag} check elapsed=${elapsedMin()}m verdict=progressing source=backoff ${signalTag(signals)}`);
          return { verdict: "progressing", source: "backoff", signals };
        }
        const digest = buildWatchDigest({
          watch, signals, task: job.params?.TASK || "", skillName: job.skillName,
          now: t, maxTimeoutMs: settings.maxTimeoutMs, progressLines: progressLines(),
        });
        const verdict = settings.model
          ? await classify(digest, { modelId: settings.model })
          : deterministicVerdict(signals);
        log(`${tag} check elapsed=${elapsedMin()}m verdict=${verdict.verdict} conf=${verdict.confidence} source=${verdict.source || "model"} ${signalTag(signals)} reason=${JSON.stringify(verdict.reason || "")}`);
        if (disposed || controller.stopped) return verdict;
        if (ACTIONABLE.has(verdict.verdict) && verdict.confidence >= settings.minConfidence) {
          await controller.raise({ verdict: verdict.verdict, reason: verdict.reason || describeSignals(signals), evidence: evidenceFor({ watch, signals, verdict, digest }) });
        }
        return { ...verdict, signals };
      } catch (err) {
        console.warn(`${tag} check failed: ${err.message}`);
        return null;
      }
    },

    /** Post the ask and start the grace timer. */
    async raise({ verdict = "looping", reason, evidence = [] }) {
      if (disposed || controller.ask || controller.stopped) return false;
      const postedAt = now();
      const deadline = postedAt + settings.graceMs;
      const text = formatAsk({
        skillName: job.skillName, userId: job.userId, platform: job.platform, verdict, reason, evidence,
        elapsedMin: elapsedMin(), stopAt: clock(deadline), graceMin: Math.round(settings.graceMs / MIN),
      });
      let posted;
      try {
        posted = await post(text);
      } catch (err) {
        console.warn(`${tag} ask post failed: ${err.message}`);
        return false;
      }
      const ts = posted?.ts || null;
      controller.ask = { ts, postedAt, deadline, text, reason };
      if (ts) getWatchdogAsks().set(ts, controller);
      timer = setTimer(() => { controller.resolve("stop", { by: "timeout", source: "grace" }); }, settings.graceMs);
      timer?.unref?.();
      log(`${tag} ask posted ts=${ts} verdict=${verdict} deadline=${new Date(deadline).toISOString()}`);
      return true;
    },

    /** Answer the pending ask: "keep" backs off, "stop" (or the grace timeout) ends the job. */
    async resolve(action, { by = null, source = "reply" } = {}) {
      const ask = controller.ask;
      if (!ask || disposed) return false;
      controller.ask = null;
      if (timer) clearTimer(timer);
      timer = null;
      if (ask.ts) getWatchdogAsks().delete(ask.ts);
      const who = by && by !== "timeout" ? (by === job.userId && job.userName ? job.userName : "an admin") : null;
      log(`${tag} ask resolved action=${action} by=${by || "?"} source=${source}`);
      if (action === "keep") {
        backoffUntil = now() + settings.backoffMs;
        backoffKinds = lastSignals?.kinds || [];
        nextCheckAt = Math.max(nextCheckAt, now() + settings.intervalMs);
        const hardStop = clock(job.startedAt + settings.maxTimeoutMs);
        await update(ask.ts, `${ask.text}\n_→ Kept running${who ? ` (${who})` : ""}._`).catch(() => {});
        await post(`_OK, letting \`${job.skillName}\` keep running. I won't ask again for ${Math.round(settings.backoffMs / MIN)} min unless it looks worse; hard stop at ${hardStop}._`).catch(() => {});
        return true;
      }
      const timedOut = by === "timeout";
      controller.stopped = { reason: ask.reason, by, timedOut, at: now() };
      await update(ask.ts, `${ask.text}\n_→ ${timedOut ? "No answer, stopping it." : `Stopping it${who ? ` (${who})` : ""}.`}_`).catch(() => {});
      try {
        await stop(controller.stopped);
      } catch (err) {
        console.warn(`${tag} stop failed: ${err.message}`);
      }
      return true;
    },

    /** Job ended: drop any pending ask and timer. */
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timer) clearTimer(timer);
      timer = null;
      const ask = controller.ask;
      controller.ask = null;
      if (ask?.ts) {
        getWatchdogAsks().delete(ask.ts);
        if (!controller.stopped) update(ask.ts, `${ask.text}\n_→ It finished before an answer._`).catch(() => {});
      }
    },
  };
  return controller;
}
