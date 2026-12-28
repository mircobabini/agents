import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildWatchDigest, classifyWatch, computeSignals, createWatchState, createWatchdog, deterministicVerdict,
  formatAsk, handleWatchdogReaction, handleWatchdogReply, isWatchdogReplyConsumed, matchReplyIntent,
  observeTranscriptLines, parseVerdict, reactionIntent, watchdogSettings,
} from "../src/runtime/skills/watchdog.js";
import { handleReaction } from "../src/runtime/skills/reactions.js";
import { getJobs, getWatchdogAsks } from "../src/runtime/skills/registry.js";
import { start } from "../src/runtime/skills/runner.js";
import { registerWorkerKind } from "../src/runtime/skills/workers/index.js";

const MIN = 60_000;
const T0 = Date.parse("2026-01-05T15:00:00.000Z");
const at = (min) => T0 + Math.round(min * MIN);

// --- Synthetic transcript records (Claude Code JSONL shapes) ---------------------

const line = (type, when, extra) => JSON.stringify({ type, timestamp: new Date(when).toISOString(), ...extra });
const toolUse = (when, id, name, input) => line("assistant", when, { message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const say = (when, text) => line("assistant", when, { message: { role: "assistant", content: [{ type: "text", text }] } });
const toolResult = (when, id, content, isError = false) => line("user", when, { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });
const notify = (when, event) => line("queue-operation", when, {
  operation: "enqueue",
  content: `<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "bench progress"</summary>\n<event>${event}</event>\n</task-notification>`,
});
const apiMeta = (when) => line("api-request", when, {});

let ids = 0;
function call(when, name, input, result, { isError = false, after = 0.1 } = {}) {
  const id = `toolu_${++ids}`;
  return [toolUse(when, id, name, input), toolResult(when + after * MIN, id, result, isError)];
}

// 12 minutes of varied setup work, the same mix a real benchmark job opens with.
function variedWork(fromMin = 0, toMin = 12) {
  const out = [];
  let n = 0;
  for (let m = fromMin; m < toMin; m += 0.4) {
    n += 1;
    const when = at(m);
    out.push(apiMeta(when));
    if (n % 5 === 0) out.push(say(when, `Checked step ${n}; moving on to the next piece of setup.`));
    if (n % 7 === 0) out.push(...call(when, "Write", { file_path: `/work/scripts/run-${n}.sh`, content: "#!/bin/sh\necho run\n" }, "File created successfully"));
    else if (n % 2) out.push(...call(when, "Bash", { command: `grep -rn "model_${n}" config | head`, description: `Search config ${n}` }, `config/models.yaml:${n}: model_${n}`));
    else out.push(...call(when, "Read", { file_path: `/work/src/file-${n}.js` }, `export const value${n} = ${n};`));
  }
  return out;
}

// Shape of a real long benchmark job: launch, poll with changing output, then one long `until … sleep 15` wait.
function legitWaitTranscript() {
  const out = [...variedWork(0, 12)];
  out.push(...call(at(12), "Bash", { command: "nohup ./run-bench.sh > bench.log 2>&1 & echo started", description: "Launch bench" }, "started"));
  out.push(say(at(12.2), "Bench launched. Polling until the first run lands."));
  for (const [i, m] of [12.5, 13, 13.5].entries()) {
    out.push(...call(at(m), "Bash", { command: "ls runs | wc -l", description: "Count finished runs" }, String(i + 1)));
  }
  out.push(...call(at(14), "Monitor", { description: "bench progress", command: "tail -f bench.log | grep --line-buffered verified" }, "Monitor started (task m1)"));
  for (let m = 15, k = 1; m <= 40; m += 2.5, k += 1) out.push(notify(at(m), `verified run-${k}`));
  out.push(say(at(14.5), "Both benches are running. I'll wait on the runs."));
  // The long foreground wait: its result never arrives inside the replay window.
  out.push(toolUse(at(15), "toolu_wait", "Bash", { command: "until grep -q ALL_DONE bench.log; do sleep 15; done; tail -5 bench.log", description: "Wait for the bench to finish" }));
  return out;
}

// 15 minutes of real work, then the same failing command and the same read, over and over.
function loopingTranscript() {
  const out = [...variedWork(0, 15)];
  for (let m = 15; m < 45; m += 1) {
    out.push(apiMeta(at(m)));
    out.push(...call(at(m), "Bash", { command: "npm test", description: "Run tests" },
      "Error: Cannot find module './config.js'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1145:15)", { isError: true }));
    out.push(...call(at(m + 0.5), "Read", { file_path: "/work/src/index.js" }, "import config from './config.js';"));
  }
  return out;
}

const timeOf = (l) => Date.parse(JSON.parse(l).timestamp);

// Feed lines in 1-minute ticks (as the progress loop does) and collect signals at each due check.
function replay(lines, { untilMin = 120, settings, onCheck }) {
  const sorted = [...lines].sort((a, b) => timeOf(a) - timeOf(b));
  const startedAt = timeOf(sorted[0]);
  const watch = createWatchState({ startedAt });
  let i = 0;
  for (let t = startedAt + MIN; t <= startedAt + untilMin * MIN; t += MIN) {
    const batch = [];
    while (i < sorted.length && timeOf(sorted[i]) <= t) batch.push(sorted[i++]);
    observeTranscriptLines(watch, batch, t);
    const min = Math.round((t - startedAt) / MIN);
    if (min >= settings.startAfterMs / MIN && min % (settings.intervalMs / MIN) === 0) onCheck(min, computeSignals(watch, settings, t), watch, t);
  }
  return watch;
}

const SETTINGS = watchdogSettings({ frontmatter: { watchdog: "true" } });

// --- Settings ------------------------------------------------------------------------

test("watchdogSettings: opt-in only, defaults, deployment overrides, kill switch, and worker gating", () => {
  assert.equal(watchdogSettings({ frontmatter: {} }), null);
  assert.equal(watchdogSettings({ frontmatter: { watchdog: "false" } }), null);
  const d = watchdogSettings({ frontmatter: { watchdog: "true" } });
  assert.equal(d.maxTimeoutMs, 120 * MIN);
  assert.equal(d.startAfterMs, 15 * MIN);
  assert.equal(d.intervalMs, 5 * MIN);
  assert.equal(d.graceMs, 5 * MIN);
  assert.equal(d.backoffMs, 30 * MIN);
  assert.equal(d.minConfidence, 0.8);
  assert.ok(d.model, "defaults to the cheap classifier model");
  assert.equal(watchdogSettings({ frontmatter: { watchdog: true, max_timeout: 90 } }).maxTimeoutMs, 90 * MIN);
  assert.equal(watchdogSettings({ frontmatter: { watchdog: "yes", max_timeout: 5000 } }).maxTimeoutMs, 480 * MIN, "clamped");
  const tuned = watchdogSettings({
    deployment: { skills: { watchdog: { max_timeout_min: 60, interval_min: 10, grace_min: 3, model: "off" } } },
    frontmatter: { watchdog: "true" },
  });
  assert.equal(tuned.maxTimeoutMs, 60 * MIN);
  assert.equal(tuned.intervalMs, 10 * MIN);
  assert.equal(tuned.graceMs, 3 * MIN);
  assert.equal(tuned.model, null);
  assert.equal(watchdogSettings({ deployment: { skills: { watchdog: { enabled: false } } }, frontmatter: { watchdog: "true" } }), null);
  assert.equal(watchdogSettings({ frontmatter: { watchdog: "true" }, workerKind: "exec" }), null);
  assert.equal(watchdogSettings({ frontmatter: { watchdog: "true" }, workerKind: "api" }), null);
});

// --- Replays ---------------------------------------------------------------------------

test("replay: a looping job (same failing call, same read) is flagged", () => {
  const flags = [];
  replay(loopingTranscript(), { untilMin: 45, settings: SETTINGS, onCheck: (min, s) => { if (s.flagged) flags.push({ min, s }); } });
  assert.ok(flags.length, "never flagged");
  const first = flags[0];
  assert.ok(first.min <= 25, `flagged late at ${first.min}m`);
  assert.ok(first.s.repeatCall?.count >= 6 || first.s.repeatError?.count >= 4);
  assert.ok(flags.some(({ s }) => s.strong), "strong by the end, so model-off mode acts too");
  assert.equal(deterministicVerdict(flags.at(-1).s).verdict, "looping");
});

// Set WATCHDOG_REPLAY_TRANSCRIPT to a real claude worker transcript (JSONL) to replay it; real transcripts are never committed.
test("replay: a real transcript from WATCHDOG_REPLAY_TRANSCRIPT is never flagged", { skip: !process.env.WATCHDOG_REPLAY_TRANSCRIPT && "set WATCHDOG_REPLAY_TRANSCRIPT to run" }, () => {
  const all = readFileSync(process.env.WATCHDOG_REPLAY_TRANSCRIPT, "utf8").split("\n").filter(Boolean)
    .filter((l) => { try { return Number.isFinite(timeOf(l)); } catch { return false; } });
  const last = Math.max(...all.map(timeOf));
  // Drop the final seconds (the hard-timeout kill) so the last wait stays in flight, then run the clock to the 120 min cap.
  const lines = all.filter((l) => timeOf(l) < last - 5_000);
  const checks = [];
  replay(lines, {
    settings: SETTINGS,
    onCheck: (min, signals) => {
      checks.push(`${min}m:${signals.inFlight ? "inflight" : "idle"}`);
      assert.equal(signals.flagged, false, `flagged at ${min}m: ${JSON.stringify({ ...signals, repeatCall: signals.repeatCall?.count, repeatError: signals.repeatError?.count })}`);
    },
  });
  console.log(`[replay] ${lines.length} lines, checks: ${checks.join(" ")}`);
});

// --- Signals ----------------------------------------------------------------------------

test("signals: a silent transcript is stalled only when nothing is running", () => {
  const watch = createWatchState({ startedAt: at(0) });
  observeTranscriptLines(watch, variedWork(0, 5), at(5));
  assert.ok(computeSignals(watch, SETTINGS, at(30)).stalled, "25 min silent, nothing in flight");
  observeTranscriptLines(watch, [toolUse(at(6), "toolu_long", "Bash", { command: "./build.sh" })], at(6));
  const s = computeSignals(watch, SETTINGS, at(60));
  assert.equal(s.stalled, null);
  assert.equal(s.inFlight.name, "Bash");
  assert.equal(s.flagged, false);
});

test("signals: deliberate wait-polls need twice the repeats; changing poll output never counts", () => {
  const sameSleepPoll = createWatchState({ startedAt: at(0) });
  for (let m = 0; m < 8; m += 1) observeTranscriptLines(sameSleepPoll, call(at(m), "Bash", { command: "sleep 60; tail -1 bench.log" }, "running r2"), at(m + 1));
  assert.equal(computeSignals(sameSleepPoll, SETTINGS, at(9)).repeatCall, null, "8 sleep-polls < 12");
  const sameCheck = createWatchState({ startedAt: at(0) });
  for (let m = 0; m < 8; m += 1) observeTranscriptLines(sameCheck, call(at(m), "Bash", { command: "cat status.txt" }, "pending"), at(m + 1));
  assert.equal(computeSignals(sameCheck, SETTINGS, at(9)).repeatCall?.count, 8);
  const changing = createWatchState({ startedAt: at(0) });
  for (let m = 0; m < 20; m += 1) observeTranscriptLines(changing, call(at(m), "Bash", { command: "cat status.txt" }, `done ${m}`), at(m + 1));
  assert.equal(computeSignals(changing, SETTINGS, at(21)).repeatCall, null);
});

test("signals: many tool calls with no edits and no narration is a weak signal", () => {
  const watch = createWatchState({ startedAt: at(0) });
  for (let m = 0; m < 40; m += 1) observeTranscriptLines(watch, call(at(m), "Read", { file_path: `/work/f${m}.js` }, `line ${m}`), at(m + 1));
  const s = computeSignals(watch, SETTINGS, at(41));
  assert.ok(s.busyNoOutput, JSON.stringify(s));
  assert.equal(s.strong, false);
  assert.equal(deterministicVerdict(s).verdict, "progressing", "weak signals never act without the model");
});

test("digest: scrubs secrets, keeps notifications and messages, and fits the budget", () => {
  const watch = createWatchState({ startedAt: at(0) });
  observeTranscriptLines(watch, [
    ...call(at(1), "Bash", { command: "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456' https://api.example.com" }, "OPENAI_API_KEY=sk-abcdefghijklmnop12345"),
    ...Array.from({ length: 40 }, (_, k) => call(at(2 + k * 0.1), "Bash", { command: `echo ${"x".repeat(300)} ${k}` }, "y".repeat(400))).flat(),
    notify(at(5), "verified run-1"),
    say(at(6), "Waiting on the bench."),
  ], at(7));
  const digest = buildWatchDigest({ watch, signals: computeSignals(watch, SETTINGS, at(7)), task: "Run the bench", skillName: "demo", now: at(7), maxTimeoutMs: 120 * MIN });
  assert.ok(digest.length <= 7000, String(digest.length));
  assert.ok(!digest.includes("abcdefghijklmnopqrstuvwxyz123456"));
  assert.ok(!digest.includes("sk-abcdefghijklmnop12345"));
  assert.match(digest, /verified run-1/);
  assert.match(digest, /Waiting on the bench\./);
  assert.match(digest, /Task: Run the bench/);
});

// --- Classifier -------------------------------------------------------------------------

test("classifyWatch parses JSON and fails safe to progressing", async () => {
  const ok = await classifyWatch("digest", {
    modelId: "stub", resolveModel: () => ({}),
    generate: async () => ({ text: 'Sure:\n{"verdict":"looping","confidence":0.92,"reason":"same failing npm test","evidence":"npm test → ERROR"}' }),
  });
  assert.deepEqual({ ...ok }, { verdict: "looping", confidence: 0.92, reason: "same failing npm test", evidence: "npm test → ERROR", source: "model" });
  const thrown = await classifyWatch("digest", { modelId: "stub", resolveModel: () => ({}), generate: async () => { throw new Error("boom"); } });
  assert.equal(thrown.verdict, "progressing");
  const garbage = await classifyWatch("digest", { modelId: "stub", resolveModel: () => ({}), generate: async () => ({ text: "it is looping" }) });
  assert.equal(garbage.verdict, "progressing");
  const slow = await classifyWatch("digest", { modelId: "stub", resolveModel: () => ({}), timeoutMs: 20, generate: () => new Promise(() => {}) });
  assert.equal(slow.verdict, "progressing");
  assert.equal(parseVerdict('{"verdict":"maybe","confidence":1}'), null);
  assert.equal(parseVerdict('{"verdict":"STALLED","confidence":7}').confidence, 1);
});

// --- Replies -----------------------------------------------------------------------------

test("matchReplyIntent: keyword replies only, ambiguous text left to chat", () => {
  for (const t of ["keep going", "Keep going!", "<@U1> keep going", "let it run", "no, keep going", "don't stop", "don’t stop", "continue", "yes", "ok", "✅"]) {
    assert.equal(matchReplyIntent(t), "keep", t);
  }
  for (const t of ["stop", "Stop it", "please stop", "kill it", "cancel", "no", "nope", "yes stop it", "🛑"]) {
    assert.equal(matchReplyIntent(t), "stop", t);
  }
  for (const t of ["", "what is it doing?", "can you check the logs first", "x".repeat(100)]) {
    assert.equal(matchReplyIntent(t), null, t);
  }
  assert.equal(reactionIntent("white_check_mark"), "keep");
  assert.equal(reactionIntent("+1::skin-tone-3"), "keep");
  assert.equal(reactionIntent("octagonal_sign"), "stop");
  assert.equal(reactionIntent("tada"), null);
});

test("formatAsk: Slack and Discord ask messages", () => {
  const args = {
    skillName: "background-agent", userId: "U_REQ", verdict: "looping", reason: "same failing `npm test` <x>",
    evidence: ["[16m] Bash: npm test", "ERROR Cannot find module './config.js'"], elapsedMin: 22, stopAt: "10:47 AM EST", graceMin: 5,
  };
  const slack = formatAsk(args);
  assert.equal(slack, [
    "<@U_REQ> Looks like `background-agent` might be in a loop after 22 min (same failing `npm test` &lt;x&gt;). Recent output:",
    "```",
    "[16m] Bash: npm test",
    "ERROR Cannot find module './config.js'",
    "```",
    "Should I let it run? Reply *keep going* (or react :white_check_mark:) to continue, *stop* (or :octagonal_sign:) to stop now. I'll stop it at 10:47 AM EST (5 min) if I don't hear back.",
  ].join("\n"));
  const discord = formatAsk({ ...args, platform: "discord", verdict: "stalled" });
  assert.match(discord, /might be stuck/);
  assert.match(discord, /\*\*keep going\*\* \(or react ✅\)/);
  assert.match(discord, /<x>/);
});

// --- Controller with a fake clock and client ---------------------------------------------

function fakeClock(start) {
  let t = start;
  const timers = [];
  return {
    now: () => t,
    setTimer: (fn, ms) => { const tm = { fn, at: t + ms, done: false }; timers.push(tm); return tm; },
    clearTimer: (tm) => { if (tm) tm.done = true; },
    async advance(ms) {
      t += ms;
      for (const tm of timers.filter((x) => !x.done && x.at <= t)) {
        tm.done = true;
        await tm.fn();
      }
    },
    pending: () => timers.filter((x) => !x.done).length,
  };
}

function harness({ classify, settings = SETTINGS, job: jobOverrides = {} } = {}) {
  const clock = fakeClock(at(0));
  const posts = [];
  const updates = [];
  const stops = [];
  const logs = [];
  const job = {
    id: "U_REQ:demo:1", skillName: "demo-skill", userId: "U_REQ", userName: "Requester",
    startedAt: at(0), channelId: "C_TEST", threadTs: "100.1", platform: "slack",
    params: { TASK: "Run the bench and compare." }, timeZone: "UTC", deployment: {}, ...jobOverrides,
  };
  const classifyCalls = [];
  const controller = createWatchdog({
    job, settings,
    post: async (text) => { posts.push(text); return { ts: `200.${posts.length}` }; },
    update: async (ts, text) => { updates.push({ ts, text }); },
    stop: async (info) => { stops.push(info); },
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    classify: async (digest, opts) => { classifyCalls.push({ digest, opts }); return classify ? classify(digest) : { verdict: "progressing", confidence: 0.5, source: "model" }; },
    log: (l) => logs.push(l),
  });
  return { clock, posts, updates, stops, logs, job, controller, classifyCalls };
}

// Drive the controller like the runner: transcript lines each minute, check() every tick; `untilAsk` stops once an ask is up.
async function drive(h, lines, toMin, { untilAsk = false } = {}) {
  const sorted = [...lines].sort((a, b) => timeOf(a) - timeOf(b));
  let i = 0;
  while (h.clock.now() < at(toMin)) {
    await h.clock.advance(MIN);
    const batch = [];
    while (i < sorted.length && timeOf(sorted[i]) <= h.clock.now()) batch.push(sorted[i++]);
    h.controller.observe(batch);
    await h.controller.check();
    if (untilAsk && h.controller.ask) return;
  }
}

const LOOPING = () => ({ verdict: "looping", confidence: 0.95, reason: "same failing npm test", evidence: "", source: "model" });

test("controller: a legit wait never calls the classifier, even one that always says looping", async () => {
  const h = harness({ classify: LOOPING });
  await drive(h, legitWaitTranscript(), 120);
  assert.equal(h.classifyCalls.length, 0);
  assert.equal(h.posts.length, 0);
  assert.ok(h.logs.some((l) => /verdict=progressing source=signals .*inflight=Bash/.test(l)), h.logs.join("\n"));
  h.controller.dispose();
});

test("controller: no checks before start_after, then one every interval", async () => {
  const h = harness();
  await drive(h, variedWork(0, 12), 31);
  const checkLogs = h.logs.filter((l) => / check /.test(l));
  assert.equal(checkLogs.length, 4, checkLogs.join("\n"));
  assert.match(checkLogs[0], /elapsed=15m/);
  h.controller.dispose();
});

test("controller: a loop asks, and the grace timer stops the job when nobody answers", async () => {
  const h = harness({ classify: LOOPING });
  await drive(h, loopingTranscript(), 40, { untilAsk: true });
  assert.equal(h.posts.length, 1, h.logs.join("\n"));
  assert.match(h.posts[0], /^<@U_REQ> Looks like `demo-skill` might be in a loop after \d+ min \(same failing npm test\)\. Recent output:\n```\n/);
  assert.match(h.posts[0], /Cannot find module/);
  assert.match(h.posts[0], /I'll stop it at \d{1,2}:\d{2} [AP]M UTC \(5 min\) if I don't hear back\.$/);
  assert.match(h.classifyCalls[0].digest, /Task: Run the bench and compare\./);
  assert.ok(h.controller.ask);
  assert.equal(getWatchdogAsks().get("200.1"), h.controller);
  await h.clock.advance(4 * MIN);
  assert.equal(h.stops.length, 0, "still inside the grace window");
  await h.clock.advance(1 * MIN);
  assert.equal(h.stops.length, 1);
  assert.equal(h.stops[0].timedOut, true);
  assert.equal(h.stops[0].reason, "same failing npm test");
  assert.equal(h.controller.ask, null);
  assert.equal(getWatchdogAsks().has("200.1"), false);
  assert.match(h.updates.at(-1).text, /→ No answer, stopping it\._$/);
  await h.controller.check();
  assert.equal(h.posts.length, 1, "no more asks after a stop");
  h.controller.dispose();
});

test("controller: low-confidence or non-actionable verdicts never ask", async () => {
  for (const verdict of [{ verdict: "looping", confidence: 0.6 }, { verdict: "stuck_waiting", confidence: 0.99 }, { verdict: "progressing", confidence: 1 }]) {
    const h = harness({ classify: () => ({ ...verdict, reason: "r", evidence: "", source: "model" }) });
    await drive(h, loopingTranscript(), 40);
    assert.ok(h.classifyCalls.length >= 1);
    assert.equal(h.posts.length, 0, JSON.stringify(verdict));
    h.controller.dispose();
  }
});

test("controller: model off acts only on strong deterministic signals", async () => {
  const h = harness({ settings: { ...SETTINGS, model: null } });
  await drive(h, loopingTranscript(), 45);
  assert.equal(h.classifyCalls.length, 0);
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0], /the same `(Bash|Read)` call ran \d+ times with the same result/);
  h.controller.dispose();
});

test("controller: \"keep going\" from the requester backs off for 30 min, then the same loop asks again", async () => {
  const h = harness({ classify: LOOPING });
  const lines = loopingTranscript();
  await drive(h, lines, 40, { untilAsk: true });
  assert.equal(h.posts.length, 1);
  const askedAt = h.clock.now();
  const handled = await handleWatchdogReply({ channelId: "C_TEST", threadTs: "100.1", userId: "U_REQ", text: "keep going", ts: "300.1" });
  assert.equal(handled, true);
  assert.equal(isWatchdogReplyConsumed("300.1"), true);
  assert.equal(await handleWatchdogReply({ channelId: "C_TEST", threadTs: "100.1", userId: "U_REQ", text: "keep going", ts: "300.1" }), true, "a redelivered reply stays consumed");
  assert.equal(h.controller.ask, null);
  assert.equal(h.stops.length, 0);
  assert.match(h.posts[1], /^_OK, letting `demo-skill` keep running\. I won't ask again for 30 min unless it looks worse; hard stop at /);
  assert.match(h.updates.at(-1).text, /→ Kept running \(Requester\)\._$/);
  const classifiedBefore = h.classifyCalls.length;
  // Same loop inside the backoff window: no classifier calls, no asks, and the cleared grace timer never fires.
  await drive(h, lines, (askedAt - T0) / MIN + 29);
  assert.equal(h.stops.length, 0);
  assert.equal(h.posts.length, 2);
  assert.equal(h.classifyCalls.length, classifiedBefore);
  assert.ok(h.logs.some((l) => /source=backoff/.test(l)));
  // Still looping once the window ends: it asks again.
  const more = [];
  for (let m = 45; m < 90; m += 1) more.push(...call(at(m), "Bash", { command: "npm test", description: "Run tests" }, "Error: Cannot find module './config.js'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1145:15)", { isError: true }));
  await drive(h, more, 90, { untilAsk: true });
  assert.equal(h.posts.length, 3, h.logs.join("\n"));
  assert.ok(h.clock.now() >= askedAt + 30 * MIN);
  assert.match(h.posts[2], /might be in a loop/);
  h.controller.dispose();
});

test("controller: inside the backoff a new kind of signal (a stall after a loop) asks again", async () => {
  const stallVerdict = () => ({ verdict: "stalled", confidence: 0.9, reason: "silent with nothing running", evidence: "", source: "model" });
  let verdict = LOOPING;
  const h = harness({ classify: () => verdict() });
  await drive(h, loopingTranscript().filter((l) => timeOf(l) < at(19.8)), 40, { untilAsk: true });
  const askedAt = h.clock.now();
  await handleWatchdogReply({ channelId: "C_TEST", threadTs: "100.1", userId: "U_REQ", text: "keep going", ts: "300.9" });
  verdict = stallVerdict;
  // The transcript stopped before 20m with nothing in flight; 20 min later it is stalled, well inside the 30 min backoff.
  await drive(h, [], (askedAt - T0) / MIN + 29, { untilAsk: true });
  assert.equal(h.posts.length, 3, h.logs.join("\n"));
  assert.ok(h.clock.now() < askedAt + 30 * MIN);
  assert.match(h.posts[2], /might be stuck/);
  h.controller.dispose();
});

test("controller: replies from others are ignored unless they are an admin; other threads never match", async () => {
  const h = harness({ classify: LOOPING });
  await drive(h, loopingTranscript(), 40, { untilAsk: true });
  assert.equal(await handleWatchdogReply({ channelId: "C_TEST", threadTs: "100.1", userId: "U_OTHER", text: "stop", ts: "301.1", isAdmin: async () => false }), false);
  assert.equal(await handleWatchdogReply({ channelId: "C_TEST", threadTs: "999.9", userId: "U_REQ", text: "stop", ts: "301.2" }), false);
  assert.equal(await handleWatchdogReply({ channelId: "C_TEST", threadTs: "100.1", userId: "U_REQ", text: "what is it doing?", ts: "301.3" }), false, "not a keyword: normal chat");
  assert.equal(h.stops.length, 0);
  assert.equal(await handleWatchdogReply({ channelId: "C_TEST", threadTs: "100.1", userId: "U_ADMIN", text: "stop", ts: "301.4", isAdmin: async () => true }), true);
  assert.equal(h.stops.length, 1);
  assert.equal(h.stops[0].timedOut, false);
  assert.equal(h.stops[0].by, "U_ADMIN");
  assert.match(h.updates.at(-1).text, /→ Stopping it \(an admin\)\._$/);
  h.controller.dispose();
});

test("controller: a reply threaded under the ask itself matches (inline DM jobs)", async () => {
  const h = harness({ classify: LOOPING, job: { threadTs: undefined } });
  await drive(h, loopingTranscript(), 40, { untilAsk: true });
  assert.equal(await handleWatchdogReply({ channelId: "C_TEST", threadTs: "200.1", userId: "U_REQ", text: "stop", ts: "302.1" }), true);
  assert.equal(h.stops.length, 1);
  h.controller.dispose();
});

test("controller: reactions on the ask answer it through the shared reaction handler", async () => {
  const h = harness({ classify: LOOPING });
  await drive(h, loopingTranscript(), 40, { untilAsk: true });
  const client = {
    users: { info: async () => ({ user: { id: "U_OTHER", name: "other" } }) },
    chat: { postMessage: async () => ({}) },
  };
  const base = { deployment: {}, workspace: "acme", client, channelId: "C_TEST", threadTs: "100.1" };
  assert.equal(await handleReaction({ ...base, userId: "U_OTHER", ackTs: "200.1", emoji: "octagonal_sign" }), false, "a non-admin stranger");
  assert.equal(await handleWatchdogReaction({ ackTs: "200.1", userId: "U_REQ", emoji: "tada" }), false);
  assert.equal(await handleReaction({ ...base, userId: "U_REQ", ackTs: "200.1", emoji: "white_check_mark" }), true);
  assert.equal(h.controller.ask, null);
  assert.equal(h.stops.length, 0);
  h.controller.dispose();
});

test("controller: dispose clears a pending ask and its timer", async () => {
  const h = harness({ classify: LOOPING });
  await drive(h, loopingTranscript(), 40, { untilAsk: true });
  assert.equal(h.clock.pending(), 1);
  h.controller.dispose();
  assert.equal(h.clock.pending(), 0);
  assert.equal(getWatchdogAsks().has("200.1"), false);
  await h.clock.advance(10 * MIN);
  assert.equal(h.stops.length, 0);
  assert.match(h.updates.at(-1).text, /→ It finished before an answer\._$/);
});

// --- Runner integration -------------------------------------------------------------------

const PROVISIONER = fileURLToPath(new URL("./fixtures/fake-workspace-provisioner.mjs", import.meta.url));
const watchdogStarts = [];
let exitOnTerm = null;
registerWorkerKind("watchdog-stub", class extends EventEmitter {
  async start(args) {
    watchdogStarts.push(args);
    writeFileSync(args.env.SKILL_PROGRESS_FILE, "Phase 1: benches launched\n");
    this.closed = false;
    return { started: Date.now() };
  }
  async kill() {
    if (this.closed) return false;
    this.closed = true;
    setImmediate(() => this.emit("close", exitOnTerm));
    return true;
  }
});

function runnerClient() {
  const posts = [];
  return {
    posts,
    chat: {
      postMessage: async (msg) => { posts.push(msg.text); return { ts: `9.${posts.length}` }; },
      update: async () => ({}),
    },
    files: { uploadV2: async () => ({}) },
  };
}

async function waitFor(fn, ms = 2000) {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("runner: watchdog skills get max_timeout as the hard cap; the kill switch falls back to timeout", async () => {
  for (const [deployment, expected] of [[{}, 120], [{ skills: { watchdog: { enabled: false } } }, 45]]) {
    const client = runnerClient();
    const handle = await start({
      deployment: { memory: { enabled: false }, ...deployment, skills: { home: tmpdir(), progress: { summary_model: "off" }, ...deployment.skills } },
      userId: "U_REQ", channelId: "C_TEST", threadTs: "1.1", client, skillName: "watchdog-skill",
      frontmatter: { worker: "watchdog-stub", cache: "false", timeout: 45, watchdog: "true" }, body: "Do it.",
    });
    assert.equal(watchdogStarts.at(-1).timeoutMs, expected * MIN);
    assert.equal(watchdogStarts.at(-1).env.BASH_MAX_TIMEOUT_MS, String(expected * MIN));
    const job = getJobs().get(handle.id);
    assert.equal(Boolean(job.watchdog), expected === 120);
    await handle.kill();
    await new Promise((resolve) => handle.on("close", resolve));
  }
});

for (const exitCode of [null, 0]) {
  test(`runner: a watchdog stop (worker exit ${exitCode}) reports the stop with progress and keeps the workspace`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "skill-watchdog-ws-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const log = join(root, "calls.jsonl");
    writeFileSync(log, "");
    exitOnTerm = exitCode;
    const client = runnerClient();
    const handle = await start({
      deployment: {
        memory: { enabled: false },
        skills: {
          home: root, progress: { summary_model: "off" },
          workspaces: { provision: [process.execPath, PROVISIONER, "--log", log, "--mode", "ok", "--root", root], name_prefix: "bg" },
        },
      },
      userId: "U_REQ", userName: "Requester", channelId: "C_TEST", threadTs: "1.1", client, skillName: "watchdog-skill",
      params: { TASK: "bench it" },
      frontmatter: { worker: "watchdog-stub", cache: "false", watchdog: "true", workspace: "example-template" }, body: "Do it.",
    });
    const closed = new Promise((resolve) => handle.on("close", resolve));
    const job = getJobs().get(handle.id);
    await waitFor(() => job.watchdog && job.progress.lines.length);
    assert.equal(await job.watchdog.raise({ verdict: "looping", reason: "same failing npm test", evidence: ["npm test → ERROR"] }), true);
    const ask = client.posts.find((p) => p.startsWith("<@U_REQ> Looks like `watchdog-skill` might be in a loop"));
    assert.ok(ask, client.posts.join("\n---\n"));
    assert.equal(await handleWatchdogReply({ channelId: "C_TEST", threadTs: "1.1", userId: "U_REQ", text: "stop", ts: `stop-${exitCode}` }), true);
    await closed;
    await waitFor(() => readFileSync(log, "utf8").trim());
    const final = client.posts.find((p) => p.includes("was stopped by the watchdog"));
    assert.ok(final, client.posts.join("\n---\n"));
    assert.match(final, /^_`watchdog-skill` was stopped by the watchdog after \d+s \(same failing npm test; stopped on request by Requester\)\. No cache was written\._/);
    assert.match(final, /_Last progress:_\n• 1m: Phase 1: benches launched/);
    assert.match(final, /Workspace kept for inspection: `[^`]+bg-watchdog-skill-/);
    assert.equal(job.status, "stopped");
    assert.equal(readFileSync(log, "utf8").split("\n").filter(Boolean).length, 1, "provisioned, never torn down");
    assert.ok(!client.posts.some((p) => p.startsWith("_`watchdog-skill` exited with code")), "no generic failure post");
    assert.ok(existsSync(root));
  });
}
