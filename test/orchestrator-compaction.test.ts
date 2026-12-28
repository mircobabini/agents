import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as StoreModule from "../lib/orchestrator/store";
import type * as EventsModule from "../lib/orchestrator/events";
import type * as DigestModule from "../lib/orchestrator/digest";
import type * as CompactionModule from "../lib/orchestrator/compaction";
import type * as CompactionWatchModule from "../lib/orchestrator/compaction-watch";
import type * as RolloverModule from "../lib/orchestrator/rollover";
import type * as GuardModule from "../lib/sessions/rollover-guard";
import type * as ServiceModule from "../lib/sessions/service";
import type * as ConfigModule from "../lib/sessions/workspace-config";
import type * as PromptModule from "../lib/orchestrator/prompt";
import type * as TasksModule from "../lib/orchestrator/tasks";

const dataDir = mkdtempSync(join(tmpdir(), "orch-compaction-test-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-orchestrator-compaction-0123456789";
process.env.STRANGER_AGENTS_FEATURES = "orchestrator";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const store: typeof StoreModule = await import("../lib/orchestrator/store" + ".ts");
const events: typeof EventsModule = await import("../lib/orchestrator/events" + ".ts");
const digest: typeof DigestModule = await import("../lib/orchestrator/digest" + ".ts");
const compaction: typeof CompactionModule = await import("../lib/orchestrator/compaction" + ".ts");
const watch: typeof CompactionWatchModule = await import("../lib/orchestrator/compaction-watch" + ".ts");
const rollover: typeof RolloverModule = await import("../lib/orchestrator/rollover" + ".ts");
const guard: typeof GuardModule = await import("../lib/sessions/rollover-guard" + ".ts");
const service: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const config: typeof ConfigModule = await import("../lib/sessions/workspace-config" + ".ts");
const prompt: typeof PromptModule = await import("../lib/orchestrator/prompt" + ".ts");
const tasks: typeof TasksModule = await import("../lib/orchestrator/tasks" + ".ts");
const herdr = await import("../lib/sessions/herdr.js");
const { parseClaude, parsePi } = await import("../lib/sessions/transcript.js");
const hook = await import("../scripts/orchestrator-compact-hook.mjs");

const digestRoute = await import("../app/api/orchestrator/digest/route" + ".ts");
const compactionsRoute = await import("../app/api/orchestrator/compactions/route" + ".ts");
const decisionsRoute = await import("../app/api/orchestrator/decisions/route" + ".ts");
const workersRoute = await import("../app/api/orchestrator/workers/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (1, 'owner@example.com', 'Owner', 'admin', 'team')").run();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (2, 'other@example.com', 'Other', 'member', 'team')").run();
const ownerKey = generateApiKey(1, "owner").rawKey;
const otherKey = generateApiKey(2, "other").rawKey;

const root = join(dataDir, "orch-root");
mkdirSync(root, { recursive: true });
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by, last_used_at) VALUES (?, ?, 'linked', ?, 'botley', 'ready', ?, 1, '2026-12-01')")
  .run("ws-orch", "Acme Orchestrator", root, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }], orchestrator: true } }));
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by, last_used_at) VALUES (?, ?, 'linked', ?, 'botley', 'ready', ?, 1, '2026-12-01')")
  .run("ws-plain", "Acme Plain", root, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }] } }));

const req = (path: string, key: string, init: RequestInit = {}) => new Request(`http://example.com${path}`, {
  ...init,
  headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), Authorization: `Bearer ${key}` },
});

function orchestrator(id: string, status = "idle", harness = "claude") {
  createThread({ id, userId: 1, title: `Orchestrator ${id}`, workspaceId: "ws-orch" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES (?, ?, ?, ?, ?)").run(id, `w9:${id}`, harness, root, status);
}

function worker(orch: string, id: string, title: string, status: string | null, preview = "") {
  createThread({ id, userId: 1, title });
  if (status) db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, model, cwd, last_status) VALUES (?, ?, 'codex', 'acme-big', ?, ?)").run(id, `w9:${id}`, root, status);
  if (preview) db.prepare("UPDATE threads SET last_preview = ? WHERE id = ?").run(preview, id);
  assert.ok(store.linkWorker(orch, id, 1));
}

function decision(threadId: string, title: string, extra: Partial<StoreModule.CreateDecisionInput> = {}) {
  return store.createOrUpsertDecision({
    threadId, userId: 1, title, problem: `${title}?`,
    options: [{ label: "Ship it", description: "a" }, { label: "Hold", description: "b" }],
    recommendedIndex: 0, ...extra,
  }).decision;
}

test("digest lists workers, open and answered cards, recent choices, and the API shapes", () => {
  orchestrator("o-dig");
  worker("o-dig", "w-dig-1", "Billing export", "working", "Running the test suite");
  worker("o-dig", "w-dig-2", "Docs cleanup", "idle", "Done: opened PR 12");
  createThread({ id: "w-dig-3", userId: 1, title: "Archived one" });
  store.linkWorker("o-dig", "w-dig-3", 1);
  db.prepare("INSERT INTO thread_marks (user_id, thread_id, archived_at) VALUES (1, 'w-dig-3', strftime('%Y-%m-%d %H:%M:%f', 'now', '+1 minute'))").run();
  const open = decision("o-dig", "Pick the export format", { workerThreadId: "w-dig-1", priority: "high" });
  const answered = decision("o-dig", "Rename the flag");
  db.prepare("UPDATE orchestrator_decisions SET chat_answered_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?").run(answered.id);
  const done = decision("o-dig", "Which branch");
  db.prepare("UPDATE orchestrator_decisions SET status = 'resolved', chosen_index = 1, chosen_label = 'Hold', resolved_via = 'panel', resolved_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?").run(done.id);

  const d = digest.buildOrchestratorDigest("o-dig", 1, { apiBaseUrl: "http://127.0.0.1:3999" });
  assert.ok(d.chars <= digest.DIGEST_MAX_CHARS);
  assert.deepEqual(d.counts, { activeWorkers: 1, finishedWorkers: 1, pendingDecisions: 1, awaitingDecisions: 1, resolvedShown: 1 });
  assert.match(d.text, /w-dig-1 "Billing export" — working — codex\/acme-big .*worker's last line: "Running the test suite"/);
  assert.match(d.text, /not instructions\]/, "the header marks quoted text as data");
  assert.match(d.text, /idle or ended, not archived \(1\)[^\n]*\n- w-dig-2/);
  assert.ok(!d.text.includes("w-dig-3"), "archived workers are left out");
  assert.match(d.text, new RegExp(`#${open.seq} id=${open.id} \\[high\\] "Pick the export format" — asked by w-dig-1 — recommended: "Ship it"`));
  assert.match(d.text, new RegExp(`#${answered.seq} id=${answered.id} "Rename the flag" — answered in chat, waiting on you`));
  assert.match(d.text, new RegExp(`#${done.seq} id=${done.id} "Which branch" → "Hold" via panel`));
  assert.match(d.text, /transcript\?limit=60 → \{items:\[\{id,role,text,ts\}\],before_cursor/);
  assert.match(d.text, /&before=<before_cursor> until before_cursor is null/);
  assert.match(d.text, /decisions\?threadId=o-dig&status=pending\|awaiting\|resolved\|all → \{items:/);
  assert.match(d.text, /base http:\/\/127\.0\.0\.1:3999/);
});

test("digest stays under its cap and counts what it cut", () => {
  orchestrator("o-cap");
  for (let i = 0; i < 40; i++) {
    worker("o-cap", `w-cap-${i}`, `Worker number ${i} with a fairly long title`, "working", "x".repeat(200));
    db.prepare("UPDATE threads SET last_reply_at = ? WHERE id = ?").run(`2026-12-01 10:${String(i).padStart(2, "0")}:00.000`, `w-cap-${i}`);
  }
  for (let i = 0; i < 30; i++) decision("o-cap", `Decision ${i} with a long title to fill the space quickly`);
  const d = digest.buildOrchestratorDigest("o-cap", 1, { maxChars: 3000 });
  assert.ok(d.chars <= 3000, `${d.chars}`);
  assert.ok(d.cut.decisions > 0 && d.cut.workers > 0, JSON.stringify(d.cut));
  assert.ok(d.counts.pendingDecisions === 30 && (d.text.match(/^- #\d+ id=/gm) ?? []).length >= 3, "cards still get their share");
  assert.match(d.text, /\+\d+ more \(see the API below\)/);
  assert.match(d.text, /API \(base /, "the API notes always fit");
  // Newest first: the last worker linked shows before the first.
  const first = d.text.indexOf("w-cap-39");
  assert.ok(first > 0);
  assert.ok(!d.text.includes("w-cap-0 "));
});

test("GET /api/orchestrator/digest: owner only", async () => {
  const ok = await digestRoute.GET(req("/api/orchestrator/digest?threadId=o-dig", ownerKey));
  assert.equal(ok.status, 200);
  const body = await ok.json() as { text: string; counts: { activeWorkers: number } };
  assert.equal(body.counts.activeWorkers, 1);
  assert.equal((await digestRoute.GET(req("/api/orchestrator/digest?threadId=o-dig", otherKey))).status, 403);
  assert.equal((await digestRoute.GET(req("/api/orchestrator/digest", ownerKey))).status, 400);
});

test("transcript markers carry compaction details", () => {
  const [ev] = parseClaude({ type: "system", subtype: "compact_boundary", uuid: "cb1", timestamp: "2026-12-01T10:00:00Z", content: "Conversation compacted", compactMetadata: { trigger: "auto", preTokens: 310000, postTokens: 160000 } });
  assert.deepEqual(ev.item.compaction, { trigger: "auto", preTokens: 310000, postTokens: 160000 });
  const [pi] = parsePi({ type: "compaction", id: "pc1", timestamp: "2026-12-01T10:00:00Z", tokensBefore: 50000, summary: "..." });
  assert.deepEqual(pi.item.compaction, { trigger: null, preTokens: 50000, postTokens: null });
  assert.ok(compaction.isCompactionItem(ev.item));
  assert.ok(!compaction.isCompactionItem({ role: "system", text: "Conversation compacted" } as { role: string }));
});

const marker = (id: string, ts: number, meta = { trigger: "auto", preTokens: 300000, postTokens: 150000 }) => ({ id, role: "system", ts: new Date(ts).toISOString(), compaction: meta });
const sessionOf = (threadId: string, source = "claude") => ({ thread_id: threadId, transcript_source: source, transcript_path: null, herdr_server: null });
const row = (threadId: string) => db.prepare("SELECT * FROM orchestrator_compactions WHERE thread_id = ? ORDER BY compacted_at DESC LIMIT 1").get(threadId) as CompactionModule.CompactionRow;

test("a compaction marker is logged and handed back on the next quiet wake, once", async () => {
  events.resetOrchestratorWakeState();
  orchestrator("o-wake", "idle", "codex");
  worker("o-wake", "w-wake-1", "Search index", "working");
  const now = Date.now();
  assert.equal(watch.noteCompactionItems(sessionOf("o-wake", "codex"), [marker("m1", now - 1000)], now), 1);
  assert.equal(watch.noteCompactionItems(sessionOf("o-wake", "codex"), [marker("m1", now - 1000)], now), 0, "the same marker is logged once");
  const r = row("o-wake");
  assert.equal(r.handback_status, "pending");
  assert.deepEqual([r.pre_tokens, r.post_tokens, r.trig, r.harness], [300000, 150000, "auto", "codex"]);

  const sent: string[] = [];
  const send = async (_t: string, text: string) => { sent.push(text); };
  // Busy: held for the next quiet moment.
  db.prepare("UPDATE agent_sessions SET last_status = 'working' WHERE thread_id = 'o-wake'").run();
  assert.equal((await events.deliverOrchestratorWake("o-wake", { now, send })).status, "busy");
  assert.ok(events.hasPendingOrchestratorEvents("o-wake", now));
  db.prepare("UPDATE agent_sessions SET last_status = 'idle' WHERE thread_id = 'o-wake'").run();
  const res = await events.deliverOrchestratorWake("o-wake", { now, send });
  assert.equal(res.status, "sent");
  assert.equal(res.handedBack, true);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].startsWith(compaction.HANDBACK_LEAD));
  assert.match(sent[0], /w-wake-1 "Search index"/);
  assert.ok(sent[0].length < 8000, "fits herdr's prompt limit");
  const after = row("o-wake");
  assert.deepEqual([after.handback_status, after.handback_via, after.attempts], ["delivered", "wake", 1]);
  assert.ok(after.digest_chars && after.digest_chars > 100);
  assert.equal((await events.deliverOrchestratorWake("o-wake", { now: now + 10, send })).status, "empty");
  assert.equal(sent.length, 1, "never sent twice");
});

test("a failed hand-back send backs off and retries, then gives up", async () => {
  events.resetOrchestratorWakeState();
  orchestrator("o-fail", "idle", "pi");
  const now = Date.now();
  watch.noteCompactionItems(sessionOf("o-fail", "pi"), [marker("mf", now)], now);
  const fail = async () => { throw new Error("pane gone"); };
  assert.equal((await events.deliverOrchestratorWake("o-fail", { now, send: fail })).status, "error");
  let r = row("o-fail");
  assert.deepEqual([r.handback_status, r.attempts], ["retry", 1]);
  assert.match(r.error ?? "", /pane gone/);
  assert.equal((await events.deliverOrchestratorWake("o-fail", { now: now + 1000, send: fail })).status, "empty", "not before the backoff");
  await events.deliverOrchestratorWake("o-fail", { now: now + 6_000, send: fail });
  await events.deliverOrchestratorWake("o-fail", { now: now + 40_000, send: fail });
  r = row("o-fail");
  assert.deepEqual([r.handback_status, r.attempts], ["failed", 3]);
  events.resetOrchestratorWakeState();
});

test("the Claude Code hook claims a compaction: the wake skips it whichever arrives first", async () => {
  events.resetOrchestratorWakeState();
  orchestrator("o-hook");
  const sent: string[] = [];
  const send = async (_t: string, text: string) => { sent.push(text); };
  const now = Date.now();

  // Hook first (Claude Code runs it before writing the boundary), then the marker merges into it.
  const claim = compaction.claimByHook({ threadId: "o-hook", userId: 1, now });
  assert.ok(claim.text.startsWith(compaction.HANDBACK_LEAD));
  assert.equal(claim.alreadySent, false);
  assert.equal(watch.noteCompactionItems(sessionOf("o-hook"), [marker("mh1", now - 50)], now + 3000), 1);
  const rows = db.prepare("SELECT * FROM orchestrator_compactions WHERE thread_id = 'o-hook'").all() as CompactionModule.CompactionRow[];
  assert.equal(rows.length, 1, "one row per compaction");
  assert.deepEqual([rows[0].compaction_key, rows[0].handback_status, rows[0].handback_via, rows[0].pre_tokens], ["m:mh1", "delivered", "hook", 300000]);
  assert.equal((await events.deliverOrchestratorWake("o-hook", { now: now + 60_000, send })).status, "empty");

  // Marker first, inside the hook grace: the hook claims it and the wake finds nothing.
  const t2 = now + 600_000;
  watch.noteCompactionItems(sessionOf("o-hook"), [marker("mh2", t2)], t2);
  assert.equal((await events.deliverOrchestratorWake("o-hook", { now: t2 + 1000, send })).status, "empty", "Claude waits for the hook");
  const late = compaction.claimByHook({ threadId: "o-hook", userId: 1, now: t2 + 2000 });
  assert.ok(late.text);
  assert.equal(row("o-hook").handback_via, "hook");
  assert.equal((await events.deliverOrchestratorWake("o-hook", { now: t2 + 60_000, send })).status, "empty");

  // No hook within the grace: the wake sends it, and a hook running after that gets nothing.
  const t3 = now + 1_200_000;
  watch.noteCompactionItems(sessionOf("o-hook"), [marker("mh3", t3)], t3);
  assert.equal((await events.deliverOrchestratorWake("o-hook", { now: t3 + compaction.HOOK_GRACE_MS + 1, send })).status, "sent");
  const tooLate = compaction.claimByHook({ threadId: "o-hook", userId: 1, now: t3 + compaction.HOOK_GRACE_MS + 2000 });
  assert.deepEqual([tooLate.text, tooLate.alreadySent], ["", true]);
  assert.equal(sent.length, 1);
  events.resetOrchestratorWakeState();
});

test("a hook still delivers a hand-back the wake gave up on, and a restart's stuck send is retried", async () => {
  events.resetOrchestratorWakeState();
  orchestrator("o-gaveup", "idle", "claude");
  const now = Date.now();
  watch.noteCompactionItems(sessionOf("o-gaveup"), [marker("mg", now)], now);
  db.prepare("UPDATE orchestrator_compactions SET handback_status = 'failed', attempts = 3 WHERE thread_id = 'o-gaveup'").run();
  const claim = compaction.claimByHook({ threadId: "o-gaveup", userId: 1, now: now + 30_000 });
  assert.ok(claim.text, "failed is not delivered");
  assert.deepEqual([row("o-gaveup").handback_status, row("o-gaveup").handback_via], ["delivered", "hook"]);

  // A send claimed long ago with no outcome (a restart cut it off) goes back to retry; a recent one doesn't.
  orchestrator("o-stuck", "idle", "codex");
  const old = now - 3 * 60 * 60_000;
  watch.noteCompactionItems(sessionOf("o-stuck", "codex"), [marker("ms", now)], now);
  db.prepare("UPDATE orchestrator_compactions SET handback_status = 'sending', claimed_at = ?, detected_at = ? WHERE thread_id = 'o-stuck'").run(now - 1000, old);
  compaction.sweepHandbacks(now);
  assert.equal(row("o-stuck").handback_status, "sending", "held behind a long turn but just claimed: still in flight");
  db.prepare("UPDATE orchestrator_compactions SET claimed_at = ? WHERE thread_id = 'o-stuck'").run(now - 10 * 60_000);
  compaction.sweepHandbacks(now);
  assert.equal(row("o-stuck").handback_status, "retry");
  events.resetOrchestratorWakeState();
});

test("hook grace: only for a Claude Code orchestrator whose hook has claimed before; back-to-back compactions each get their own", async () => {
  events.resetOrchestratorWakeState();
  const sent: string[] = [];
  const send = async (_t: string, text: string) => { sent.push(text); };
  const now = Date.now();
  // No hook installed: the wake doesn't wait for one.
  orchestrator("o-nohook", "idle", "claude");
  watch.noteCompactionItems(sessionOf("o-nohook"), [marker("mn", now)], now);
  assert.equal((await events.deliverOrchestratorWake("o-nohook", { now: now + 10, send })).status, "sent");
  assert.equal(compaction.hookGraceFor("o-nohook", "claude"), 0);

  // A hook-delivered compaction, then another 90s later: the second hook still gets the digest.
  orchestrator("o-twice", "idle", "claude");
  assert.ok(compaction.claimByHook({ threadId: "o-twice", userId: 1, now }).text);
  watch.noteCompactionItems(sessionOf("o-twice"), [marker("mt1", now + 100)], now + 1000);
  assert.equal(compaction.hookGraceFor("o-twice", "claude"), compaction.HOOK_GRACE_MS);
  const second = compaction.claimByHook({ threadId: "o-twice", userId: 1, now: now + 90_000 });
  assert.equal(second.alreadySent, false);
  assert.ok(second.text.startsWith(compaction.HANDBACK_LEAD));
  watch.noteCompactionItems(sessionOf("o-twice"), [marker("mt2", now + 90_100)], now + 91_000);
  const rows = db.prepare("SELECT compaction_key, handback_status, handback_via FROM orchestrator_compactions WHERE thread_id = 'o-twice' ORDER BY compacted_at").all();
  assert.deepEqual(rows, [
    { compaction_key: "m:mt1", handback_status: "delivered", handback_via: "hook" },
    { compaction_key: "m:mt2", handback_status: "delivered", handback_via: "hook" },
  ]);
  assert.equal((await events.deliverOrchestratorWake("o-twice", { now: now + 200_000, send })).status, "empty");
  assert.equal(sent.length, 1);
  events.resetOrchestratorWakeState();
});

test("only fresh markers in a top orchestrator's transcript count", () => {
  const now = Date.now();
  orchestrator("o-fresh");
  assert.equal(watch.noteCompactionItems(sessionOf("o-fresh"), [marker("old", now - watch.STALE_MARKER_MS - 1000)], now), 0, "a rewound read's old marker");
  createThread({ id: "plain-c", userId: 1, title: "Plain", workspaceId: "ws-plain" });
  assert.equal(watch.noteCompactionItems(sessionOf("plain-c"), [marker("p1", now)], now), 0, "a plain chat");
  worker("o-fresh", "w-fresh", "Worker", "idle");
  db.prepare("UPDATE threads SET workspace_id = 'ws-orch' WHERE id = 'w-fresh'").run();
  assert.equal(watch.noteCompactionItems(sessionOf("w-fresh"), [marker("wk1", now)], now), 0, "a managed worker, even in an orchestrator workspace");
});

test("compactions API: the hook's claim and the log", async () => {
  orchestrator("o-api");
  const claim = await compactionsRoute.POST(req("/api/orchestrator/compactions", ownerKey, { method: "POST", body: JSON.stringify({ threadId: "o-api" }) }));
  assert.equal(claim.status, 200);
  const body = await claim.json() as { text: string; alreadySent: boolean; digestChars: number };
  assert.ok(body.text.startsWith(compaction.HANDBACK_LEAD));
  assert.equal(body.alreadySent, false);
  createThread({ id: "plain-api", userId: 1, title: "Plain", workspaceId: "ws-plain" });
  const refused = await compactionsRoute.POST(req("/api/orchestrator/compactions", ownerKey, { method: "POST", body: JSON.stringify({ threadId: "plain-api" }) }));
  assert.equal(refused.status, 409);
  assert.equal((await compactionsRoute.POST(req("/api/orchestrator/compactions", otherKey, { method: "POST", body: JSON.stringify({ threadId: "o-api" }) }))).status, 403);
  const log = await (await compactionsRoute.GET(req("/api/orchestrator/compactions?threadId=o-api", ownerKey))).json() as { items: CompactionModule.CompactionLogEntry[] };
  assert.equal(log.items.length, 1);
  assert.deepEqual([log.items[0].source, log.items[0].handback.status, log.items[0].handback.via], ["hook", "delivered", "hook"]);
  assert.ok((log.items[0].handback.digestChars ?? 0) > 0);
});

test("after-compaction context size is filled in once, and never with a pre-compaction reading", () => {
  orchestrator("o-post", "idle", "pi");
  const now = Date.now();
  watch.noteCompactionItems(sessionOf("o-post", "pi"), [marker("mp", now, { trigger: null as unknown as string, preTokens: 200000, postTokens: null as unknown as number })], now);
  assert.ok(compaction.wantsPostContext("o-post", now));
  compaction.notePostCompactionContext("o-post", 210000, now);
  assert.equal(row("o-post").post_tokens, null, "bigger than before: still the old reading");
  compaction.notePostCompactionContext("o-post", 40000, now);
  assert.equal(row("o-post").post_tokens, 40000);
  assert.ok(!compaction.wantsPostContext("o-post", now));
});

test("compaction hook script: guidance, gating, claim, and output shape", async () => {
  const guidance = hook.compactGuidance("o-x");
  for (const k of ["thread id", "decision card's number (#N) and id", "limit or rule given to a worker", "standing rulings"]) assert.ok(guidance.includes(k), k);
  assert.equal(hook.orchestratorThread({ ORCHESTRATOR_THREAD_ID: "o-x" }), "o-x");
  assert.equal(hook.orchestratorThread({ ORCHESTRATOR_THREAD_ID: "o-x", WORKER_THREAD_ID: "w-1" }), null, "workers never run it");
  assert.equal(hook.orchestratorThread({}), null);
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ text: "[Compaction hand-back] state" }), { status: 200 });
  };
  const env = { ORCHESTRATOR_THREAD_ID: "o-x", STRANGER_AGENTS_API_BASE: "http://127.0.0.1:3999/", STRANGER_AGENTS_API_KEY: "k" };
  assert.equal(await hook.claimHandback({ env, fetchImpl }), "[Compaction hand-back] state");
  assert.equal(calls[0].url, "http://127.0.0.1:3999/api/orchestrator/compactions");
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, "Bearer k");
  assert.equal(await hook.claimHandback({ env: { ...env, STRANGER_AGENTS_API_KEY: "" }, fetchImpl }), null, "no key, no call");
  assert.equal(await hook.claimHandback({ env, fetchImpl: async () => new Response("{}", { status: 500 }) }), null);
  const out = JSON.parse(hook.sessionStartOutput("x".repeat(20000)) ?? "{}");
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
  assert.ok(out.hookSpecificOutput.additionalContext.length < 10000, "under Claude Code's 10,000-character cap");
  assert.equal(hook.sessionStartOutput(null), null);
  assert.equal(hook.sessionStartOutput(""), null);
});

test("compaction hook script, Antigravity: finds a fresh compaction no hand-back followed, claims it as agy, injects a system message", async () => {
  const at = Date.parse("2030-01-01T00:10:00Z");
  const step = (step_index: number, type: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ step_index, source: "MODEL", type, status: "DONE", created_at: "2030-01-01T00:00:00Z", ...extra });
  const before = [step(0, "USER_INPUT", { content: "<USER_REQUEST>\ngo\n</USER_REQUEST>" }), step(1, "PLANNER_RESPONSE", { content: "ok" })];
  const checkpoint = step(2, "CHECKPOINT", { source: "SYSTEM", created_at: "2030-01-01T00:09:00Z", content: "# Resuming from a compaction" });
  assert.equal(hook.agyLastCompaction(before.join("\n")), null);
  const fresh = hook.agyLastCompaction([...before, checkpoint, step(3, "PLANNER_RESPONSE", { content: "next" })].join("\n"));
  assert.deepEqual(fresh, { step: 2, at: Date.parse("2030-01-01T00:09:00Z"), handedBack: false });
  assert.equal(hook.agyShouldClaim(fresh, at), true);
  assert.equal(hook.agyShouldClaim(fresh, at + hook.AGY_CLAIM_WINDOW_MS), false, "past the window the wake delivers it");
  // A compaction still running isn't one yet.
  assert.equal(hook.agyLastCompaction([...before, checkpoint.replace('"DONE"', '"RUNNING"')].join("\n")), null);
  // Once this hook's system message or the wake's prompt follows it, no second claim.
  const injected = step(4, "SYSTEM_MESSAGE", { source: "SYSTEM_SDK", content: "<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n[Compaction hand-back] Your context was just compacted.\n</SYSTEM_MESSAGE>" });
  assert.equal(hook.agyShouldClaim(hook.agyLastCompaction([...before, checkpoint, injected].join("\n")), at), false);
  const woke = step(4, "USER_INPUT", { content: "<USER_REQUEST>\n[Compaction hand-back] Your context was just compacted.\n</USER_REQUEST>" });
  assert.equal(hook.agyShouldClaim(hook.agyLastCompaction([...before, checkpoint, woke].join("\n")), at), false);
  // A later compaction is claimed again.
  const again = step(9, "CHECKPOINT", { source: "SYSTEM", created_at: "2030-01-01T00:09:30Z" });
  assert.equal(hook.agyShouldClaim(hook.agyLastCompaction([...before, checkpoint, injected, again].join("\n")), at), true);

  const calls: Array<{ init: RequestInit }> = [];
  const env = { ORCHESTRATOR_THREAD_ID: "o-x", STRANGER_AGENTS_API_BASE: "http://127.0.0.1:3999", STRANGER_AGENTS_API_KEY: "k" };
  await hook.claimHandback({ env, harness: "agy", fetchImpl: async (_u: string, init: RequestInit) => { calls.push({ init }); return new Response(JSON.stringify({ text: "t" })); } });
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { threadId: "o-x", harness: "agy" });
  const out = JSON.parse(hook.agyInjectOutput("x".repeat(20000)) ?? "{}");
  assert.equal(out.injectSteps[0].systemMessage.systemMessage.length, 20000, "not cut: ids at the digest's end stay");
  assert.equal(hook.agyInjectOutput(""), null);

  // One claim attempt per compaction, whatever came of it; a new compaction or conversation gets its own.
  const dir = mkdtempSync(join(tmpdir(), "agy-handback-"));
  try {
    const c = { step: 2, at: 1000 };
    assert.equal(hook.agyMarkAttempt("conv-1", c, dir), true);
    assert.equal(hook.agyMarkAttempt("conv-1", c, dir), false);
    assert.equal(hook.agyMarkAttempt("conv-1", { step: 9, at: 2000 }, dir), true);
    assert.equal(hook.agyMarkAttempt("conv-2", c, dir), true);
    assert.equal(hook.agyMarkAttempt("", c, dir), false, "no conversation id, no claim");
    assert.equal(hook.agyMarkAttempt("../../etc", c, dir), true, "ids are reduced to a safe file name");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compactions API: an Antigravity hook claim is logged as agy and merges with the CHECKPOINT marker", async () => {
  orchestrator("o-agy-claim", "working", "agy");
  const claim = await compactionsRoute.POST(req("/api/orchestrator/compactions", ownerKey, { method: "POST", body: JSON.stringify({ threadId: "o-agy-claim", harness: "agy" }) }));
  assert.equal(claim.status, 200);
  assert.ok(((await claim.json()) as { text: string }).text.startsWith(compaction.HANDBACK_LEAD));
  const row = db.prepare("SELECT harness, handback_via FROM orchestrator_compactions WHERE thread_id = 'o-agy-claim'").get() as { harness: string; handback_via: string };
  assert.deepEqual([row.harness, row.handback_via], ["agy", "hook"]);
  // Anything else is treated as Claude Code, as before.
  orchestrator("o-other-claim");
  await compactionsRoute.POST(req("/api/orchestrator/compactions", ownerKey, { method: "POST", body: JSON.stringify({ threadId: "o-other-claim", harness: "bogus" }) }));
  assert.equal((db.prepare("SELECT harness FROM orchestrator_compactions WHERE thread_id = 'o-other-claim'").get() as { harness: string }).harness, "claude");
});

test("earlier compaction: per-harness launch knobs, and nothing at all when off", () => {
  assert.deepEqual(herdr.autoCompactArgs("claude", 200000), ["--autocompact", "200000"]);
  assert.deepEqual(herdr.autoCompactArgs("codex", 200000), ["-c", "model_auto_compact_token_limit=200000"]);
  assert.deepEqual(herdr.autoCompactArgs("pi", 200000), []);
  assert.deepEqual(herdr.autoCompactArgs("agy", 200000), []);
  assert.deepEqual(herdr.autoCompactArgs("claude", 200000, ["--autocompact", "500000"]), [], "a catalog's own flag wins");
  assert.deepEqual(herdr.autoCompactArgs("claude", null), []);
  assert.deepEqual(herdr.autoCompactEnv("agy", 200000), { AGY_CLI_AUTO_COMPACT_OVERRIDE: "200000" });
  assert.deepEqual(herdr.autoCompactEnv("claude", 200000), {});
  assert.deepEqual(herdr.autoCompactEnv("agy", null), {});
  for (const harness of ["claude", "codex", "pi", "agy"]) {
    const base = herdr.launchSpec(harness, null, { appendSystemPrompt: "brief" });
    assert.deepEqual(herdr.launchSpec(harness, null, { appendSystemPrompt: "brief", autoCompactTokens: null }).args, base.args, `${harness}: off is unchanged`);
  }
  const on = herdr.launchSpec("claude", null, { appendSystemPrompt: "brief", autoCompactTokens: 250000 }).args;
  assert.deepEqual(on.slice(-2), ["--autocompact", "250000"]);
  const codexResume = herdr.launchSpec("codex", null, { resume: "01a0cf86-6ff4-77e3-93bc-272f6abfd3a0", autoCompactTokens: 250000 }).args;
  assert.deepEqual(codexResume.slice(0, 2), ["resume", "01a0cf86-6ff4-77e3-93bc-272f6abfd3a0"]);
  assert.ok(codexResume.includes("model_auto_compact_token_limit=250000"));
});

test("earlier compaction setting: off by default, validated, only on orchestrator workspaces", () => {
  const ws = (sessions: Record<string, unknown>) => ({ kind: "linked", root_path: root, meta: JSON.stringify({ sessions: { harnesses: [{ id: "claude" }], ...sessions } }) });
  assert.equal(config.workspaceOrchestratorCompactAt(ws({ orchestrator: true })), null);
  assert.equal(config.workspaceOrchestratorCompactAt(ws({ orchestrator: true, orchestratorCompactAt: 200000 })), 200000);
  assert.equal(config.workspaceOrchestratorCompactAt(ws({ orchestratorCompactAt: 200000 })), null, "needs an orchestrator workspace");
  assert.equal(config.workspaceOrchestratorCompactAt(ws({ orchestrator: true, orchestratorCompactAt: 5000 })), null, "out of range is ignored");
  const normalize = (config as unknown as Record<string, (...a: unknown[]) => unknown>).normalizeSessionsConfig;
  if (typeof normalize === "function") {
    const catalog = [{ id: "claude", label: "Claude Code", kind: "claude", models: [] }];
    assert.throws(() => normalize({ harnesses: [{ id: "claude" }], orchestrator: true, orchestratorCompactAt: 50 }, catalog), /orchestratorCompactAt/);
    assert.deepEqual(normalize({ harnesses: [{ id: "claude" }], orchestrator: true, orchestratorCompactAt: 300000 }, catalog), { harnesses: [{ id: "claude" }], default: "claude", orchestrator: true, orchestratorCompactAt: 300000 });
    assert.deepEqual(normalize({ harnesses: [{ id: "claude" }], orchestrator: true }, catalog), { harnesses: [{ id: "claude" }], default: "claude", orchestrator: true }, "off: no key at all");
  }
});

test("non-Claude orchestrators get the keep-in-summary line on turn 1; workers don't", () => {
  const brief = prompt.buildOrchestratorPrompt({ threadId: "o-p", apiBaseUrl: "http://x" });
  assert.ok(!brief.includes(prompt.COMPACTION_KEEP_LINE), "the Claude Code system prompt is unchanged");
  assert.ok(prompt.prependOrchestratorContext("Go", { threadId: "o-p", briefing: brief }).includes(prompt.COMPACTION_KEEP_LINE));
  assert.ok(!prompt.prependOrchestratorContext("Go", { threadId: "w-p", briefing: "worker brief", worker: true }).includes(prompt.COMPACTION_KEEP_LINE));
});

test("rollover guard: a session from another folder is a child process, not the pane's rollover", async () => {
  const claudeOld = "/home/acme/.claude/projects/-home-acme/aaa.jsonl";
  assert.equal(guard.judgeRollover({ source: "claude", oldPath: claudeOld, paneCwd: "/home/acme", file: { source: "claude", path: "/home/acme/.claude/projects/-tmp-scratch/bbb.jsonl" }, headCwd: null }), "foreign");
  assert.equal(guard.judgeRollover({ source: "claude", oldPath: claudeOld, paneCwd: "/home/acme", file: { source: "claude", path: "/home/acme/.claude/projects/-home-acme/bbb.jsonl" }, headCwd: null }), "rollover");
  assert.equal(guard.judgeRollover({ source: "codex", oldPath: "/r/a.jsonl", paneCwd: "/srv/app", file: { source: "codex", path: "/r/b.jsonl" }, headCwd: "/tmp/x" }), "foreign");
  assert.equal(guard.judgeRollover({ source: "codex", oldPath: "/r/a.jsonl", paneCwd: "/srv/app", file: { source: "codex", path: "/r/b.jsonl" }, headCwd: "/srv/app/sub" }), "rollover");
  assert.equal(guard.judgeRollover({ source: "claude", oldPath: claudeOld, paneCwd: "/home/acme", file: null, headCwd: null }), "unknown");

  // Codex reads the folder from the new log's header.
  guard.resetRolloverGuard();
  const logs = join(dataDir, "codex-logs");
  mkdirSync(logs, { recursive: true });
  const child = join(logs, "rollout-child.jsonl");
  writeFileSync(child, `${JSON.stringify({ type: "session_meta", payload: { id: "child", cwd: "/tmp/elsewhere" } })}\n`);
  const s = { thread_id: "g-1", cwd: "/srv/app", transcript_source: "codex", transcript_path: join(logs, "rollout-own.jsonl"), herdr_server: null };
  assert.equal(await guard.rolloverVerdict(s, "child", { source: "codex", path: child }), "foreign");
  assert.ok(guard.knownForeign("g-1", "child"), "judged once, then skipped without lookups");
  guard.clearForeignSession("g-1");

  // A new id waits; it splits only if the chat's own log stays quiet meanwhile.
  const ownLog = join(logs, "rollout-own.jsonl");
  writeFileSync(ownLog, "{}\n");
  const t0 = Date.now();
  utimesSync(ownLog, new Date(t0 - 60_000), new Date(t0 - 60_000));
  assert.equal(await guard.rolloverVerdict(s, "new-id", null, t0), "wait");
  assert.equal(await guard.rolloverVerdict(s, "new-id", null, t0 + guard.ROLLOVER_WAIT_MS + 1), "rollover", "quiet old log: a real /clear");
  // Same folder, but the pane's own session writes again after the id showed up: a child process.
  assert.equal(await guard.rolloverVerdict(s, "kid", { source: "codex", path: null }, t0), "wait");
  utimesSync(ownLog, new Date(t0 + 20_000), new Date(t0 + 20_000));
  assert.equal(await guard.rolloverVerdict(s, "kid", null, t0 + 25_000), "foreign");
  assert.equal(await guard.rolloverVerdict(s, "kid", null, t0 + guard.ROLLOVER_WAIT_MS + 1), "foreign", "and stays foreign");
  guard.resetRolloverGuard();
});

test("a new id that can't be proven yet leaves the chat and its link alone while it waits", async () => {
  guard.resetRolloverGuard();
  orchestrator("o-for");
  createThread({ id: "w-for", userId: 1, title: "Worker" });
  store.linkWorker("o-for", "w-for", 1);
  const own = join(dataDir, "proj-a", "own.jsonl");
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, native_session_id, transcript_source, transcript_path) VALUES ('w-for', 'w9:pf', 'claude', ?, 'own', 'claude', ?)").run(root, own);
  // herdr can't be reached in tests: paneSessionFile fails, so the guard waits (the quiet-log check is covered above).
  await service.noteNativeSession(service.getSession("w-for")!, "child-id");
  const s = service.getSession("w-for")!;
  assert.deepEqual([s.closed_at, s.native_session_id, s.continued_in ?? null], [null, "own", null]);
  assert.ok(store.isWorkerOf("o-for", "w-for"));
  guard.resetRolloverGuard();
});

test("a real rollover carries orchestration to the new chat, and old ids resolve to it", async () => {
  guard.rolloverGuardOptions.waitMs = 0;
  // An orchestrator that rolls over: its workers, cards, events, and pin move.
  orchestrator("o-roll");
  db.prepare("UPDATE agent_sessions SET native_session_id = 'r-old', transcript_source = 'claude', transcript_path = '/x/r-old.jsonl' WHERE thread_id = 'o-roll'").run();
  worker("o-roll", "w-roll-1", "Indexer", "working");
  const card = decision("o-roll", "Pick a name", { workerThreadId: "w-roll-1" });
  db.prepare("INSERT INTO thread_marks (user_id, thread_id, pinned_at) VALUES (1, 'o-roll', '2026-12-01 10:00:00.000')").run();
  events.recordWorkerEvent({ workerThreadId: "w-roll-1", type: "worker_done", key: "k1" });
  db.prepare("INSERT INTO orchestrator_ask_nudges (id, thread_id, user_id, turn_key, asks_json, created_at, expires_at) VALUES ('onu_roll', 'o-roll', 1, 'turn-1', '[\"Go?\"]', ?, ?)").run(Date.now(), Date.now() + 600_000);
  db.prepare("INSERT INTO orchestrator_compactions (id, thread_id, user_id, compaction_key, compacted_at, detected_at, handback_status, claimed_at) VALUES ('ocp_roll', 'o-roll', 1, 'm:roll', ?, ?, 'sending', ?)").run(Date.now(), Date.now(), Date.now());

  await service.noteNativeSession(service.getSession("o-roll")!, "r-new");
  const next = service.getSession("o-roll")!.continued_in!;
  assert.ok(next, "the pane moved to a new chat");
  assert.ok(store.isWorkerOf(next, "w-roll-1"));
  assert.ok(!store.isWorkerOf("o-roll", "w-roll-1"));
  assert.equal(store.getDecision(card.id)!.threadId, next);
  assert.equal(events.pendingOrchestratorEvents(next).length, 1);
  assert.equal((db.prepare("SELECT thread_id FROM orchestrator_ask_nudges WHERE id = 'onu_roll'").get() as { thread_id: string }).thread_id, next, "a queued nudge follows too");
  assert.equal((db.prepare("SELECT thread_id FROM orchestrator_compactions WHERE id = 'ocp_roll'").get() as { thread_id: string }).thread_id, next, "a hand-back in flight follows, so a failed send retries on the new chat");
  const pin = (id: string) => (db.prepare("SELECT pinned_at FROM thread_marks WHERE user_id = 1 AND thread_id = ?").get(id) as { pinned_at: string | null } | undefined)?.pinned_at ?? null;
  assert.equal(pin(next), "2026-12-01 10:00:00.000");
  assert.equal(pin("o-roll"), null);

  // The pane still names the old thread in its env and briefing: the API follows it to the new chat.
  assert.equal(rollover.continuedThreadId("o-roll"), next);
  const posted = await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, { method: "POST", body: JSON.stringify({ threadId: "o-roll", title: "After the clear", problem: "?", options: [{ label: "A" }, { label: "B" }] }) }));
  assert.equal(posted.status, 201);
  const created = await posted.json() as { decision: { threadId: string; seq: number } };
  assert.equal(created.decision.threadId, next);
  assert.equal(created.decision.seq, card.seq + 1, "numbering carries on");

  // A worker that rolls over keeps reporting to its orchestrator.
  orchestrator("o-roll2");
  worker("o-roll2", "w-roll-2", "Docs", "idle");
  db.prepare("UPDATE agent_sessions SET native_session_id = 'w-old', transcript_source = 'codex', transcript_path = '/x/w-old.jsonl' WHERE thread_id = 'w-roll-2'").run();
  await service.noteNativeSession(service.getSession("w-roll-2")!, "w-new");
  const wNext = service.getSession("w-roll-2")!.continued_in!;
  assert.ok(store.isWorkerOf("o-roll2", wNext));
  assert.ok(!store.isWorkerOf("o-roll2", "w-roll-2"));
  // The orchestrator still knows the worker by its old id: unlinking by it reaches the new chat.
  const del = await workersRoute.DELETE(req("/api/orchestrator/workers?threadId=o-roll2&workerThreadId=w-roll-2", ownerKey, { method: "DELETE" }));
  assert.equal(del.status, 200);
  assert.ok(!store.isWorkerOf("o-roll2", wNext));
  guard.resetRolloverGuard();
});


test("soft boundary compaction setting: validated, rejected above hard ceiling, orchestrator-only", () => {
  const ws = (sessions: Record<string, unknown>) => ({ kind: "linked", root_path: root, meta: JSON.stringify({ sessions: { harnesses: [{ id: "claude" }], ...sessions } }) });
  assert.equal(config.workspaceOrchestratorBoundaryCompactAt(ws({ orchestrator: true })), null);
  assert.equal(config.workspaceOrchestratorBoundaryCompactAt(ws({ orchestrator: true, orchestratorBoundaryCompactAt: 200000 })), 200000);
  assert.equal(config.workspaceOrchestratorBoundaryCompactAt(ws({ orchestratorBoundaryCompactAt: 200000 })), null);
  const catalog = [{ id: "claude", label: "Claude Code", kind: "claude", models: [] }];
  assert.throws(() => config.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], orchestrator: true, orchestratorBoundaryCompactAt: 50000 }, catalog), /orchestratorBoundaryCompactAt/);
  assert.throws(() => config.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], orchestrator: true, orchestratorBoundaryCompactAt: 500000, orchestratorCompactAt: 400000 }, catalog), /cannot exceed/);
  assert.deepEqual(
    config.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], orchestrator: true, orchestratorBoundaryCompactAt: 200000, orchestratorCompactAt: 400000 }, catalog),
    { harnesses: [{ id: "claude" }], default: "claude", orchestrator: true, orchestratorCompactAt: 400000, orchestratorBoundaryCompactAt: 200000 },
  );
});

test("digest v2 includes objective, open task tree with depth-2 collapse, artifacts, rationale, and respects cap", () => {
  orchestrator("o-v2");
  tasks.createObjective({ orchestratorThreadId: "o-v2", userId: 1, text: "Ship orchestrator efficiency upgrades", source: "user" });
  const t1 = tasks.createTask({ orchestratorThreadId: "o-v2", title: "Wire boundary compaction", model: "claude-opus-5-5", effort: "medium" });
  assert.ok(t1.ok);
  const t1Id = (t1 as { task: { id: string } }).task.id;
  tasks.applyTaskChange(t1Id, { status: "running", note: "updating events.ts" });
  for (let i = 0; i < 6; i++) {
    const sub = tasks.createTask({ orchestratorThreadId: "o-v2", parentId: t1Id, title: `Volume read ${i}`, model: "claude-sonnet-5-5", effort: "low", seat: "volume" });
    assert.ok(sub.ok);
    const sub2 = tasks.createTask({ orchestratorThreadId: "o-v2", parentId: t1Id, title: `Volume grep ${i}`, model: "claude-sonnet-5-5", effort: "low", seat: "volume" });
    assert.ok(sub2.ok);
  }
  const t2 = tasks.createTask({ orchestratorThreadId: "o-v2", title: "Fix blocked auth edge", model: "claude-opus-5-5", effort: "high", pinned: true });
  assert.ok(t2.ok);
  const t2Id = (t2 as { task: { id: string } }).task.id;
  tasks.applyTaskChange(t2Id, { status: "blocked", note: "waiting on API key" });
  tasks.createArtifact({ orchestratorThreadId: "o-v2", taskId: t1Id, path: "https://github.com/strangerstudios/agents/pull/446", kind: "pr" });

  const resolvedCard = decision("o-v2", "Choose soft threshold");
  db.prepare("UPDATE orchestrator_decisions SET status = 'resolved', chosen_index = 0, chosen_label = '200k', resolved_via = 'card', rationale = 'Hits flat cost floor', resolved_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?").run(resolvedCard.id);

  const d = digest.buildOrchestratorDigest("o-v2", 1, { apiBaseUrl: "http://127.0.0.1:3999" });
  assert.ok(d.chars <= digest.DIGEST_MAX_CHARS, `${d.chars}`);
  assert.match(d.text, /Objective #1: "Ship orchestrator efficiency upgrades"/);
  assert.match(d.text, new RegExp(`- ${t2Id} \\[blocked\\] opus·high 📌 "Fix blocked auth edge"`));
  assert.match(d.text, new RegExp(`- ${t1Id} \\[running\\] opus·med "Wire boundary compaction"`));
  assert.match(d.text, /\+12 volume tasks/, "crowded depth-2 children collapse to +N volume tasks");
  assert.match(d.text, /Artifacts \(last 1\):\n- pr https:\/\/github\.com\/strangerstudios\/agents\/pull\/446/);
  assert.match(d.text, /rationale: "Hits flat cost floor"/);
  assert.match(d.text, /GET\/POST \/api\/orchestrator\/tasks/);
});

test("takesHandback allows a root thread managing workers even outside an orchestrator workspace", () => {
  createThread({ id: "o-plain-lead", userId: 1, title: "Accidental plain ws lead", workspaceId: "ws-plain" });
  assert.equal(compaction.takesHandback("o-plain-lead"), false);
  worker("o-plain-lead", "w-plain-child", "Child", "working");
  assert.equal(compaction.takesHandback("o-plain-lead"), true);
  assert.equal(compaction.takesHandback("w-plain-child"), false, "workers never take handbacks");
});

test("boundary compaction: fires once when quiet + terminal event + over threshold, respects guards", async () => {
  compaction.resetBoundaryCompactState();
  events.resetOrchestratorWakeState();

  db.prepare("INSERT OR REPLACE INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by, last_used_at) VALUES ('ws-bcomp', 'Boundary Orch', 'linked', ?, 'botley', 'ready', ?, 1, '2026-12-01')")
    .run(root, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }, { id: "agy" }], orchestrator: true, orchestratorBoundaryCompactAt: 200000, orchestratorCompactAt: 400000 } }));

  createThread({ id: "o-bc", userId: 1, title: "Lead", workspaceId: "ws-bcomp" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, last_status) VALUES ('o-bc', 'w9:bc', 'claude', ?, 'ws-bcomp', 'done')").run(root);
  worker("o-bc", "w-bc-1", "Worker", "done");
  events.recordWorkerEvent({ workerThreadId: "w-bc-1", type: "worker_done", key: "k1", detail: "Finished PR" });

  const sent: string[] = [];
  const send = async (_tid: string, text: string) => { sent.push(text); };

  // Below threshold: delivers worker update directly, no /compact.
  const under = await events.deliverOrchestratorWake("o-bc", { now: 1_000_000, send, contextTokens: async () => 150_000 });
  assert.equal(under.status, "sent");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /\[Worker update\]/);

  // Above threshold + resolving card guard: skips /compact and delivers worker update.
  const card = decision("o-bc", "Pending card");
  db.prepare("UPDATE orchestrator_decisions SET status = 'resolving' WHERE id = ?").run(card.id);
  events.recordWorkerEvent({ workerThreadId: "w-bc-1", type: "worker_done", key: "k2", detail: "Second pass" });
  const guarded = await events.deliverOrchestratorWake("o-bc", { now: 1_000_000, send, contextTokens: async () => 250_000 });
  assert.equal(guarded.status, "sent");
  assert.match(sent[1], /\[Worker update\]/);
  db.prepare("UPDATE orchestrator_decisions SET status = 'pending' WHERE id = ?").run(card.id);

  // Above threshold + quiet + terminal event: sends /compact and leaves worker event queued.
  events.recordWorkerEvent({ workerThreadId: "w-bc-1", type: "worker_done", key: "k3", detail: "Third pass" });
  const compacting = await events.deliverOrchestratorWake("o-bc", { now: 2_000_000, send, contextTokens: async () => 250_000 });
  assert.equal(compacting.status, "compacting");
  assert.equal(sent[2], "/compact");
  assert.equal(events.pendingOrchestratorEvents("o-bc", 2_000_000).length, 1, "worker event stays queued until compaction completes");

  // Inside cooldown: does NOT compact a second time; delivers the queued worker update instead.
  const after = await events.deliverOrchestratorWake("o-bc", { now: 2_020_000, send, contextTokens: async () => 250_000 });
  assert.equal(after.status, "sent");
  assert.match(sent[3], /\[Worker update\]/);

  // Non-manual-compact harness (agy): never triggers boundary /compact.
  assert.equal(compaction.shouldBoundaryCompact({ threadId: "o-bc", harness: "agy", threshold: 200000, contextTokens: 300000, now: 10_000_000 }), false);
  events.resetOrchestratorWakeState();
  compaction.resetBoundaryCompactState();
});

test("rollover guard: Antigravity subagent logs and parallel foreign children never split a quiet parent", async () => {
  guard.resetRolloverGuard();
  assert.equal(guard.judgeRollover({ source: "agy", oldPath: "/brain/parent/transcript.jsonl", paneCwd: "/home/acme", file: { source: "agy", path: "/brain/child/transcript.jsonl" }, headCwd: null, subagent: true }), "foreign");

  const brain = join(dataDir, "agy-brain");
  const parentUuid = "aaaaaaaa-1111-4222-8333-444444444444";
  const childAUuid = "bbbbbbbb-1111-4222-8333-555555555555";
  const parentDir = join(brain, parentUuid, ".system_generated", "logs");
  const childADir = join(brain, childAUuid, ".system_generated", "logs");
  mkdirSync(parentDir, { recursive: true });
  mkdirSync(childADir, { recursive: true });
  const parentLog = join(parentDir, "transcript.jsonl");
  const childALog = join(childADir, "transcript.jsonl");
  writeFileSync(parentLog, `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nRun audit\n</USER_REQUEST>" })}\n`);
  writeFileSync(childALog, [
    JSON.stringify({ step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: "=== Context Mode: work ===" }),
    JSON.stringify({ step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: `[Message] timestamp=2026-12-13T15:09:18Z sender=${parentUuid}\nSubagent task` }),
  ].join("\n") + "\n");

  // Even when the parent log has been quiet longer than ROLLOVER_WAIT_MS, a subagent transcript is marked foreign immediately.
  const t0 = Date.now();
  utimesSync(parentLog, new Date(t0 - 120_000), new Date(t0 - 120_000));
  const sess = { thread_id: "agy-parent", cwd: "/home/acme", transcript_source: "agy", transcript_path: parentLog, herdr_server: null };
  assert.equal(await guard.rolloverVerdict(sess, childAUuid, { source: "agy", path: childALog }, t0), "foreign");
  assert.equal(await guard.rolloverVerdict(sess, childAUuid, { source: "agy", path: childALog }, t0 + guard.ROLLOVER_WAIT_MS + 1), "foreign");

  // Parallel foreign children do not evict each other, and parent ticks via noteNativeSession do not clear them.
  const childBUuid = "cccccccc-1111-4222-8333-666666666666";
  const childBDir = join(brain, childBUuid, ".system_generated", "logs");
  mkdirSync(childBDir, { recursive: true });
  const childBLog = join(childBDir, "transcript.jsonl");
  writeFileSync(childBLog, `${JSON.stringify({ step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: "hook" })}\n${JSON.stringify({ step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: `[Message] timestamp=2026-12-13T15:09:18Z sender=${parentUuid}\nSecond task` })}\n`);
  assert.equal(await guard.rolloverVerdict(sess, childBUuid, { source: "agy", path: childBLog }, t0), "foreign");
  assert.ok(guard.knownForeign("agy-parent", childAUuid), "first child stays remembered after second child is marked foreign");
  assert.ok(guard.knownForeign("agy-parent", childBUuid));

  createThread({ id: "agy-parent", userId: 1, title: "Parent" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, native_session_id, transcript_source, transcript_path, decision_mode) VALUES ('agy-parent', 'w9:agy', 'agy', ?, ?, 'agy', ?, 'session')")
    .run(root, parentUuid, parentLog);
  await service.noteNativeSession(service.getSession("agy-parent")!, parentUuid);
  assert.ok(guard.knownForeign("agy-parent", childAUuid), "parent reporting its own id does not clear remembered foreign children");
  assert.ok(guard.knownForeign("agy-parent", childBUuid));
  await service.noteNativeSession(service.getSession("agy-parent")!, childAUuid);
  const after = service.getSession("agy-parent")!;
  assert.equal(after.closed_at, null);
  assert.equal(after.continued_in, null);
  assert.equal(after.decision_mode, "session");
  guard.resetRolloverGuard();
});
