// Web Push (notifications.push): subscriptions, which inbox changes push, presence, and sending.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as StoreModule from "../lib/push/store";
import type * as ReasonModule from "../lib/push/reason";
import type * as PresenceModule from "../lib/push/presence";
import type * as SendModule from "../lib/push/send";
import type * as WatcherModule from "../lib/push/watcher";
import type * as DbModule from "../lib/db";
import type * as EventsModule from "../lib/inbox-events";
import type * as OrchestratorStore from "../lib/orchestrator/store";
import type * as LogoutRoute from "../app/api/auth/logout/route";
import type * as CookieModule from "../lib/push/cookie";

const require = createRequire(import.meta.url);
const webpush = require("web-push");
const ece = require("http_ece");

const dataDir = mkdtempSync(join(tmpdir(), "push-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_FEATURES = "notifications.push,orchestrator";
// Throwaway keys for this test only.
const vapid = webpush.generateVAPIDKeys();
process.env.STRANGER_AGENTS_VAPID_PUBLIC_KEY = vapid.publicKey;
process.env.STRANGER_AGENTS_VAPID_PRIVATE_KEY = vapid.privateKey;
process.env.STRANGER_AGENTS_VAPID_SUBJECT = "mailto:admin@example.com";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const store: typeof StoreModule = await import("../lib/push/store" + ".ts");
const { pushReason }: typeof ReasonModule = await import("../lib/push/reason" + ".ts");
const { notePresence, isPresent, PRESENT_MS, MAX_TABS_PER_USER, presenceTabCount }: typeof PresenceModule = await import("../lib/push/presence" + ".ts");
const { sendPush, isPushServiceEndpoint, setPushSender, retryAfterMs }: typeof SendModule = await import("../lib/push/send" + ".ts");
const { ensurePushWatcher, lockScreenTitle, payloadFor }: typeof WatcherModule = await import("../lib/push/watcher" + ".ts");
const logoutRoute: typeof LogoutRoute = await import("../app/api/auth/logout/route" + ".ts");
const { buildPushDeviceCookie, clearPushDeviceCookie }: typeof CookieModule = await import("../lib/push/cookie" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { listInboxStates, setInboxMark } = await import("../lib/inbox" + ".ts");
const { waitingCount } = await import("../lib/inbox-state" + ".ts");
const { publishInboxChange }: typeof EventsModule = await import("../lib/inbox-events" + ".ts");
const { createOrUpsertDecision: createDecision, linkWorker }: typeof OrchestratorStore = await import("../lib/orchestrator/store" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
const userId = Number(db.prepare("INSERT INTO users (email, name, role) VALUES ('push@example.com', 'Push', 'member')").run().lastInsertRowid);
const fcm = (n: number) => `https://fcm.googleapis.com/fcm/send/device-${n}`;
const keys = { p256dh: "BAAA", auth: "abcd" };

test("only real push subscriptions to known push services are accepted", () => {
  assert.deepEqual(store.parseSubscription({ endpoint: fcm(1), keys }), { endpoint: fcm(1), keys });
  assert.equal(store.parseSubscription({ endpoint: "http://fcm.googleapis.com/x", keys }), null);
  assert.equal(store.parseSubscription({ endpoint: fcm(1), keys: { p256dh: "x" } }), null);
  assert.equal(store.parseSubscription("nope"), null);
  assert.ok(isPushServiceEndpoint("https://web.push.apple.com/abc"));
  assert.ok(isPushServiceEndpoint("https://wns2-bn3p.notify.windows.com/w/?token=x"));
  assert.ok(isPushServiceEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x"));
  assert.ok(!isPushServiceEndpoint("https://evil.example.com/fcm.googleapis.com"));
  assert.ok(!isPushServiceEndpoint("https://fcm.googleapis.com.evil.example.com/x"));
  assert.ok(!isPushServiceEndpoint("https://127.0.0.1/x"));
  // Explicit ports and credentials are refused; a default :443 is normalized away.
  assert.ok(!isPushServiceEndpoint("https://fcm.googleapis.com:8443/fcm/send/x"));
  assert.ok(!isPushServiceEndpoint("https://fcm.googleapis.com:80/fcm/send/x"));
  assert.ok(!isPushServiceEndpoint("https://u:p@fcm.googleapis.com/fcm/send/x"));
  assert.ok(isPushServiceEndpoint("https://fcm.googleapis.com:443/fcm/send/x"));
});

test("push reasons: a new card, entering Blocked, a session chat entering Needs you", () => {
  const row = { archived: false, unread: false, working: false, blocked: false, managed: false, pendingDecisions: 0, harness: "claude" };
  assert.equal(pushReason(row, { ...row, pendingDecisions: 1 }), "decision");
  assert.equal(pushReason(row, { ...row, blocked: true }), "blocked");
  assert.equal(pushReason(row, { ...row, unread: true }), "needs");
  assert.equal(pushReason({ ...row, unread: true }, { ...row, unread: true }), null);
  assert.equal(pushReason({ ...row, working: true }, { ...row, unread: true }), "needs");
  // Plain chats, working chats, managed workers, and archived chats don't push a reply.
  assert.equal(pushReason({ ...row, harness: null }, { ...row, harness: null, unread: true }), null);
  assert.equal(pushReason(row, { ...row, unread: true, working: true }), null);
  assert.equal(pushReason(row, { ...row, unread: true, managed: true }), null);
  assert.equal(pushReason(row, { ...row, unread: true, archived: true }), null);
});

test("presence: any focused tab in the last two minutes holds pushes back; each tab reports on its own", () => {
  const now = 1_000_000;
  assert.equal(isPresent(99, now), false);
  notePresence(99, "laptop", true, now);
  notePresence(99, "phone", false, now + 1000);
  assert.equal(isPresent(99, now + 1000), true);
  assert.equal(isPresent(99, now + PRESENT_MS + 1), false);
  notePresence(99, "laptop", false, now + 2000);
  assert.equal(isPresent(99, now + 2000), false);
  // Switching tabs: the new tab's focus and the old tab's blur can land in either order.
  notePresence(98, "tab-b", true, now);
  notePresence(98, "tab-a", false, now + 10);
  assert.equal(isPresent(98, now + 20), true);
  notePresence(98, "tab-a", false, now + 30);
  notePresence(98, "tab-b", true, now + 40);
  assert.equal(isPresent(98, now + 50), true);
  // The last tab closing (pagehide reports not focused) ends presence at once.
  notePresence(98, "tab-b", false, now + 60);
  assert.equal(isPresent(98, now + 70), false);
});

test("presence keeps at most MAX_TABS_PER_USER tabs per person, dropping the least recently heard", () => {
  const now = 5_000_000;
  notePresence(97, "live", true, now);
  for (let i = 0; i < MAX_TABS_PER_USER + 20; i++) {
    notePresence(97, `junk-${i}`, false, now + 1 + i);
    // The tab the person is using keeps reporting, so it's never the oldest.
    if (i % 10 === 0) notePresence(97, "live", true, now + 1 + i);
  }
  assert.equal(presenceTabCount(97), MAX_TABS_PER_USER);
  assert.equal(isPresent(97, now + 100), true);
  // Ids past 64 characters are cut, so a long id can't grow an entry.
  notePresence(96, "x".repeat(10_000), true, now);
  assert.equal(presenceTabCount(96), 1);
  // Everyone gone quiet: the person is forgotten.
  assert.equal(isPresent(96, now + PRESENT_MS + 1), false);
  assert.equal(presenceTabCount(96), 0);
});

test("a failing subscription backs off (doubling, or the service's Retry-After) instead of being hit on every push", async () => {
  const payload = { title: "t", body: "b", tag: "x", threadId: "t1", badge: 1 };
  store.saveSubscription(userId, { endpoint: fcm(70), keys }, "ua");
  let calls = 0;
  const busy = async () => { calls++; throw Object.assign(new Error("busy"), { statusCode: 503, headers: {} }); };
  assert.deepEqual(await sendPush(userId, payload, busy), { sent: 0, pruned: 0, skipped: 0 });
  assert.deepEqual(await sendPush(userId, payload, busy), { sent: 0, pruned: 0, skipped: 1 });
  assert.equal(calls, 1);
  const row = () => db.prepare("SELECT fail_count, retry_after FROM push_subscriptions WHERE endpoint = ?").get(fcm(70)) as { fail_count: number; retry_after: string };
  assert.equal(row().fail_count, 1);
  // Once the wait is over it's tried again, and the next wait doubles.
  db.prepare("UPDATE push_subscriptions SET retry_after = ? WHERE endpoint = ?").run(new Date(Date.now() - 1000).toISOString(), fcm(70));
  const before = Date.now();
  await sendPush(userId, payload, busy);
  assert.equal(calls, 2);
  assert.equal(row().fail_count, 2);
  const wait = Date.parse(row().retry_after) - before;
  assert.ok(wait >= 2 * store.BACKOFF_BASE_MS - 1000 && wait <= 2 * store.BACKOFF_BASE_MS + 5000, String(wait));
  // A delivery clears it.
  db.prepare("UPDATE push_subscriptions SET retry_after = NULL WHERE endpoint = ?").run(fcm(70));
  assert.deepEqual(await sendPush(userId, payload, async () => {}), { sent: 1, pruned: 0, skipped: 0 });
  assert.deepEqual(row(), { fail_count: 0, retry_after: null });
  // 401/403 back off too; 404/410 still drop it at once.
  await sendPush(userId, payload, async () => { throw Object.assign(new Error("no"), { statusCode: 403 }); });
  assert.equal(row().fail_count, 1);
  db.prepare("UPDATE push_subscriptions SET retry_after = NULL WHERE endpoint = ?").run(fcm(70));
  assert.deepEqual(await sendPush(userId, payload, async () => { throw Object.assign(new Error("gone"), { statusCode: 410 }); }), { sent: 0, pruned: 1, skipped: 0 });
  assert.deepEqual(store.listSubscriptions(userId), []);
  // The schedule, capped, and a longer Retry-After wins.
  assert.equal(store.backoffMs(1), store.BACKOFF_BASE_MS);
  assert.equal(store.backoffMs(3), 4 * store.BACKOFF_BASE_MS);
  assert.equal(store.backoffMs(50), store.BACKOFF_MAX_MS);
  assert.equal(store.backoffMs(1, 10 * 60_000), 10 * 60_000);
  assert.equal(store.backoffMs(1, 10 * store.BACKOFF_MAX_MS), store.BACKOFF_MAX_MS);
  assert.equal(retryAfterMs({ "retry-after": "120" }), 120_000);
  assert.equal(retryAfterMs({ "retry-after": new Date(1_000_000 + 30_000).toUTCString() }, 1_000_000), 30_000);
  assert.equal(retryAfterMs({}), null);
  assert.equal(retryAfterMs(undefined), null);
});

test("the push-device cookie is SameSite=Strict, so a cross-site link to logout doesn't carry it", () => {
  assert.match(buildPushDeviceCookie("00000000-0000-0000-0000-000000000000"), /; HttpOnly; SameSite=Strict;/);
  assert.match(clearPushDeviceCookie(), /; SameSite=Strict; Max-Age=0/);
});

test("an endpoint moves to another account only with the same keys (the same browser)", () => {
  const other = Number(db.prepare("INSERT INTO users (email, name, role) VALUES ('other@example.com', 'Other', 'member')").run().lastInsertRowid);
  const first = store.saveSubscription(userId, { endpoint: fcm(40), keys }, "ua");
  assert.ok(first.ok);
  // Knowing the endpoint isn't enough.
  assert.deepEqual(store.saveSubscription(other, { endpoint: fcm(40), keys: { p256dh: "BXXX", auth: "zzzz" } }, "ua"), { ok: false });
  assert.deepEqual(store.listSubscriptions(other), []);
  // The browser itself (same keys) can: another person signed in on it.
  const moved = store.saveSubscription(other, { endpoint: fcm(40), keys }, "ua");
  assert.ok(moved.ok && first.ok && moved.deviceId !== first.deviceId);
  assert.deepEqual(store.listSubscriptions(userId).map((s) => s.endpoint), []);
  assert.deepEqual(store.listSubscriptions(other).map((s) => s.endpoint), [fcm(40)]);
  // The owner re-sending keeps its device id.
  const again = store.saveSubscription(other, { endpoint: fcm(40), keys }, "ua");
  assert.ok(again.ok && moved.ok && again.deviceId === moved.deviceId);
  store.deleteSubscription(other, fcm(40));
});

test("sign-out drops this browser's subscription by its device cookie and clears the cookie", async () => {
  const saved = store.saveSubscription(userId, { endpoint: fcm(50), keys }, "ua");
  store.saveSubscription(userId, { endpoint: fcm(51), keys }, "ua");
  assert.ok(saved.ok);
  const res = await logoutRoute.GET(new Request("http://localhost/api/auth/logout", { headers: { cookie: `agents_session=x; agents_push_device=${saved.ok ? saved.deviceId : ""}` } }));
  assert.equal(res.status, 302);
  const cookies = res.headers.getSetCookie();
  assert.ok(cookies.some((c) => c.startsWith("agents_push_device=;") && c.includes("Max-Age=0")));
  assert.deepEqual(store.listSubscriptions(userId).map((s) => s.endpoint), [fcm(51)]);
  // No cookie: only the session cookie is cleared.
  const plain = await logoutRoute.POST(new Request("http://localhost/api/auth/logout", { method: "POST" }));
  assert.equal(plain.headers.getSetCookie().length, 1);
  store.deleteSubscription(userId, fcm(51));
});

test("401/403 keep a subscription until it has failed for 30 days; a delivery resets that", async () => {
  store.saveSubscription(userId, { endpoint: fcm(60), keys }, "ua");
  const refuse = async () => { throw Object.assign(new Error("forbidden"), { statusCode: 403 }); };
  assert.deepEqual(await sendPush(userId, { title: "t", body: "b", tag: "x", threadId: "t1", badge: 1 }, refuse), { sent: 0, pruned: 0, skipped: 0 });
  assert.equal(store.listSubscriptions(userId).length, 1);
  assert.equal(store.noteAuthFailure(fcm(60), Date.now() + store.AUTH_FAILURE_PRUNE_MS - 60_000), false);
  store.markSent(fcm(60));
  assert.equal(store.noteAuthFailure(fcm(60), Date.now() + store.AUTH_FAILURE_PRUNE_MS + 60_000), false);
  assert.equal(store.noteAuthFailure(fcm(60), Date.now() + 2 * store.AUTH_FAILURE_PRUNE_MS + 120_000), true);
  assert.equal(store.listSubscriptions(userId).length, 0);
});

test("lock screens show only titles the person typed or the smart-titles pass wrote", () => {
  createThread({ id: "slice1", userId, title: "please email my landlord about the late rent" });
  createThread({ id: "named1", userId, title: "Rent" });
  createThread({ id: "smart1", userId, title: "Landlord email" });
  db.prepare("UPDATE threads SET title_manual = 1 WHERE id = 'named1'").run();
  db.prepare("UPDATE threads SET title_smart = 1 WHERE id = 'smart1'").run();
  assert.equal(lockScreenTitle("slice1"), null);
  assert.equal(lockScreenTitle("named1"), "Rent");
  assert.equal(lockScreenTitle("smart1"), "Landlord email");
  assert.equal(lockScreenTitle("missing"), null);
});

test("sending prunes subscriptions the push service says are gone, keeps the rest", async () => {
  store.saveSubscription(userId, { endpoint: fcm(10), keys }, "ua");
  store.saveSubscription(userId, { endpoint: fcm(11), keys }, "ua");
  store.saveSubscription(userId, { endpoint: fcm(12), keys }, "ua");
  // A row that somehow points elsewhere is dropped without a request.
  db.prepare("INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth) VALUES ('https://internal.example.com/x', ?, 'k', 'a')").run(userId);
  const hits: string[] = [];
  const { sent, pruned } = await sendPush(userId, { title: "t", body: "b", tag: "x", threadId: "t1", badge: 1 }, async (sub) => {
    hits.push(sub.endpoint);
    if (sub.endpoint === fcm(10)) throw Object.assign(new Error("gone"), { statusCode: 410 });
    if (sub.endpoint === fcm(11)) throw Object.assign(new Error("busy"), { statusCode: 503 });
  });
  assert.equal(sent, 1);
  assert.equal(pruned, 2);
  assert.ok(!hits.includes("https://internal.example.com/x"));
  assert.deepEqual(store.listSubscriptions(userId).map((s) => s.endpoint).sort(), [fcm(11), fcm(12)]);
  for (const s of store.listSubscriptions(userId)) store.deleteSubscription(userId, s.endpoint);
});

test("the encrypted payload decrypts with the device's keys and carries a VAPID header", () => {
  const device = createECDH("prime256v1");
  device.generateKeys();
  const auth = randomBytes(16);
  const sub = { endpoint: fcm(20), keys: { p256dh: device.getPublicKey("base64url"), auth: auth.toString("base64url") } };
  const payload = JSON.stringify({ title: "Acme", body: "Needs you", tag: "needs-x", threadId: "x", badge: 2 });
  const req = webpush.generateRequestDetails(sub, payload, { vapidDetails: { subject: "mailto:admin@example.com", publicKey: vapid.publicKey, privateKey: vapid.privateKey }, TTL: 60 });
  assert.equal(req.headers["Content-Encoding"], "aes128gcm");
  assert.match(req.headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  const plain = ece.decrypt(req.body, { version: "aes128gcm", privateKey: device, authSecret: auth.toString("base64url") });
  assert.deepEqual(JSON.parse(plain.toString("utf8")), JSON.parse(payload));
});

test("the watcher pushes a new decision card once, with the chat title, card title, and count, and not while present", async () => {
  // Earlier tests may have left the listener running; start from none.
  db.prepare("DELETE FROM push_subscriptions").run();
  ensurePushWatcher();
  const sent: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
  setPushSender(async (sub, body) => { sent.push({ endpoint: sub.endpoint, body: JSON.parse(body) }); });
  createThread({ id: "orch1", userId, title: "Botley orchestrator" });
  createThread({ id: "quiet1", userId, title: "Quiet chat" });
  db.prepare("UPDATE threads SET title_manual = 1 WHERE id = 'orch1'").run();
  // Something already waiting when the device subscribes doesn't push.
  createDecision({ threadId: "orch1", userId, title: "Old card", problem: "p", options: [{ label: "a" }, { label: "b" }] });
  store.saveSubscription(userId, { endpoint: fcm(30), keys }, "ua");
  ensurePushWatcher();
  publishInboxChange("orch1");
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(sent.length, 0);

  createDecision({ threadId: "orch1", userId, title: "Pick a deploy window", problem: "p", options: [{ label: "a" }, { label: "b" }] });
  publishInboxChange("quiet1");
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].endpoint, fcm(30));
  assert.equal(sent[0].body.title, "Botley orchestrator");
  assert.equal(sent[0].body.body, "Decision: Pick a deploy window");
  assert.equal(sent[0].body.threadId, "orch1");
  assert.equal(sent[0].body.badge, 2);
  assert.match(String(sent[0].body.tag), /^decision-/);

  notePresence(userId, "desk", true);
  createDecision({ threadId: "orch1", userId, title: "Third", problem: "p", options: [{ label: "a" }, { label: "b" }] });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(sent.length, 1);
  notePresence(userId, "desk", false);

  // A slice of the prompt as the title never reaches the lock screen.
  db.prepare("UPDATE threads SET title_manual = 0 WHERE id = 'orch1'").run();
  createDecision({ threadId: "orch1", userId, title: "Fourth", problem: "p", options: [{ label: "a" }, { label: "b" }] });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].body.title, "Stranger Agents");
  assert.equal(sent[1].body.body, "Decision: Fourth");

  // The push service dropping the last device stops the listener.
  setPushSender(async () => { throw Object.assign(new Error("gone"), { statusCode: 410 }); });
  createDecision({ threadId: "orch1", userId, title: "Fifth", problem: "p", options: [{ label: "a" }, { label: "b" }] });
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(store.listSubscriptions(userId), []);
  setPushSender(async (sub, body) => { sent.push({ endpoint: sub.endpoint, body: JSON.parse(body) }); });
  db.prepare("INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth) VALUES (?, ?, 'k', 'a')").run(fcm(31), userId);
  createDecision({ threadId: "orch1", userId, title: "Sixth", problem: "p", options: [{ label: "a" }, { label: "b" }] });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(sent.length, 2);
  db.prepare("DELETE FROM push_subscriptions").run();
  setPushSender(null);
});

test("push badge matches waitingCount and ignores finished workers when their orchestrator closes or archives", async () => {
  const { recordWorkerEvent } = await import("../lib/orchestrator/events" + ".ts");
  const { markSessionGone } = await import("../lib/sessions/service" + ".ts");
  const live = (globalThis as typeof globalThis & { __agentsSessionLive?: Map<string, unknown> }).__agentsSessionLive ??= new Map();

  const uid = Number(db.prepare("INSERT INTO users (email, name, role) VALUES ('badge-push@example.com', 'BadgePush', 'admin')").run().lastInsertRowid);
  const stamp = "2026-12-23 10:00:00.000";
  createThread({ id: "po-orch", userId: uid, title: "Orch" });
  createThread({ id: "po-done-1", userId: uid, title: "Finished 1" });
  createThread({ id: "po-done-2", userId: uid, title: "Finished 2" });
  createThread({ id: "po-blocked", userId: uid, title: "Blocked worker" });
  createThread({ id: "po-normal", userId: uid, title: "Normal chat" });
  db.prepare("UPDATE threads SET title_manual = 1 WHERE id IN ('po-blocked', 'po-normal')").run();
  for (const id of ["po-done-1", "po-done-2", "po-blocked", "po-normal"]) {
    db.prepare("UPDATE threads SET last_reply_at = ?, last_preview = 'Done', last_role = 'assistant' WHERE id = ?").run(stamp, id);
  }
  linkWorker("po-orch", "po-done-1", uid);
  linkWorker("po-orch", "po-done-2", uid);
  linkWorker("po-orch", "po-blocked", uid);
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('po-orch', 'wp:1', 'claude', '/tmp', 'idle')").run();
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status, closed_at) VALUES ('po-done-1', 'wp:2', 'claude', '/tmp', 'done', ?)").run(stamp);
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('po-done-2', 'wp:3', 'claude', '/tmp', 'idle')").run();
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('po-blocked', 'wp:4', 'claude', '/tmp', 'blocked')").run();
  recordWorkerEvent({ workerThreadId: "po-blocked", type: "worker_blocked", key: "po-blk-1", detail: "Allow?" });
  live.set("po-blocked", { status: "blocked", line: null, dialog: "Allow?" });

  db.prepare("DELETE FROM push_subscriptions").run();
  ensurePushWatcher();
  const sent: Array<{ body: Record<string, unknown> }> = [];
  setPushSender(async (_sub, body) => { sent.push({ body: JSON.parse(body) }); });
  store.saveSubscription(uid, { endpoint: fcm(80), keys }, "ua");
  ensurePushWatcher();

  try {
    // Baseline: only normal unread chat counts (1); finished workers & handled blocked worker don't.
    const normalRow = listInboxStates(uid, ["po-normal"])[0];
    assert.equal(waitingCount(listInboxStates(uid)), 1);
    assert.equal(payloadFor(uid, normalRow, "needs").badge, 1);

    // Close and archive orchestrator: finished pre-close workers must NOT push or inflate badge,
    // while the actively blocked orphan worker pushes once with badge === waitingCount (2).
    markSessionGone("po-orch");
    setInboxMark(uid, "po-orch", "archive");
    await new Promise((r) => setTimeout(r, 400));

    assert.equal(sent.length, 1, "only the actively blocked orphan worker should push");
    assert.equal(sent[0].body.threadId, "po-blocked");
    assert.equal(sent[0].body.title, "Blocked worker");
    assert.equal(sent[0].body.body, "Needs you");
    assert.equal(sent[0].body.badge, 2);
    assert.equal(sent[0].body.badge, waitingCount(listInboxStates(uid)));

    // A worker replying AFTER the orchestrator closed/archived flips managed: false and pushes with updated badge (3).
    db.prepare("UPDATE threads SET title_manual = 1, last_reply_at = '2999-01-01 00:00:00.000', last_preview = 'Late finish' WHERE id = 'po-done-2'").run();
    publishInboxChange("po-done-2");
    await new Promise((r) => setTimeout(r, 400));

    assert.equal(sent.length, 2, "post-close worker reply must push");
    assert.equal(sent[1].body.threadId, "po-done-2");
    assert.equal(sent[1].body.title, "Finished 2");
    assert.equal(sent[1].body.body, "Needs you");
    assert.equal(sent[1].body.badge, 3);
    assert.equal(sent[1].body.badge, waitingCount(listInboxStates(uid)));
  } finally {
    live.delete("po-blocked");
    db.prepare("DELETE FROM push_subscriptions").run();
    ensurePushWatcher();
    setPushSender(null);
  }
});

test("a push subscription alone leaves the session watcher at its 10s cadence; an open inbox stream speeds it to every tick", async () => {
  const { sessionPollDue } = await import("../lib/sessions/watcher" + ".ts");
  const { subscriberCount, listenerCount, subscribeInbox } = await import("../lib/inbox-events" + ".ts");
  db.prepare("DELETE FROM push_subscriptions").run();
  ensurePushWatcher();
  const baseViewers = subscriberCount();
  const baseListeners = listenerCount();
  store.saveSubscription(userId, { endpoint: fcm(90), keys }, "ua");
  ensurePushWatcher();
  try {
    // The push watcher listens but isn't a viewer.
    assert.equal(listenerCount(), baseListeners + 1);
    assert.equal(subscriberCount(), baseViewers);
    assert.equal(baseViewers, 0);
    const now = 1_000_000;
    assert.equal(sessionPollDue(now, now - 2_000), false, "2s after the last poll is too soon with push only");
    assert.equal(sessionPollDue(now, now - 9_999), false);
    assert.equal(sessionPollDue(now, now - 10_000), true, "push lag is bounded by the 10s poll");

    // An inbox stream (viewer) polls every tick, and stops counting once it unsubscribes (abort).
    const stop = subscribeInbox(() => {}, { viewer: true });
    assert.equal(subscriberCount(), 1);
    assert.equal(sessionPollDue(now, now - 2_000), true);
    stop();
    assert.equal(subscriberCount(), 0);
    assert.equal(sessionPollDue(now, now - 2_000), false);
  } finally {
    db.prepare("DELETE FROM push_subscriptions").run();
    ensurePushWatcher();
  }
  assert.equal(listenerCount(), baseListeners);
});
