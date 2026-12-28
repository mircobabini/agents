// Inbox rules (lib/inbox-state.ts) and per-user marks over SQLite (lib/inbox.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as StateModule from "../lib/inbox-state";
import type * as InboxModule from "../lib/inbox";
import type * as DbModule from "../lib/db";
import type * as EventsModule from "../lib/inbox-events";

const dataDir = mkdtempSync(join(tmpdir(), "inbox-"));
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { messagePreview, isUnread, isArchived, buildSections, chipCounts, parseStamp, olderView, trackSections, nextHold, HOLD_GRACE_MS, avatarStateOf, sectionOf, createBlockedTracker, isStale, FRESH_MS }: typeof StateModule = await import("../lib/inbox-state" + ".ts");
const { listInboxStates, setInboxMark }: typeof InboxModule = await import("../lib/inbox" + ".ts");
const { getDb, createThread, upsertMessage, bulkUpsertMessages, backfillInboxRows }: typeof DbModule = await import("../lib/db" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

type Item = StateModule.InboxItem;
const item = (over: Partial<Item>): Item => ({
  id: "x", title: "Chat", updatedAt: "2026-01-01 10:00:00", starred: false, projectId: null, agentId: null, workspaceId: null,
  preview: "", lastRole: null, model: null, unread: false, archived: false, working: false, ...over,
});

test("preview flattens markdown text parts and skips tool parts", () => {
  const parts = [
    { type: "reasoning", text: "hidden" },
    { type: "text", text: "## Done\n\n- Fixed **the** [sitemap](https://example.com) bug\n```js\nconst x = 1;\n```\nsnake_case stays" },
    { type: "tool-search", input: {} },
  ];
  assert.equal(messagePreview(parts), "Done Fixed the sitemap bug snake_case stays");
  assert.equal(messagePreview("nope"), "");
  assert.ok(messagePreview([{ type: "text", text: "a".repeat(400) }]).length <= 160);
});

test("unread when the agent replied after the last look, or when forced", () => {
  assert.equal(isUnread({ last_reply_at: null, seen_at: null, unread: 0 }), false);
  assert.equal(isUnread({ last_reply_at: "2026-01-01 10:00:00.500", seen_at: null, unread: 0 }), true);
  assert.equal(isUnread({ last_reply_at: "2026-01-01 10:00:00.500", seen_at: "2026-01-01 10:00:01.000", unread: 0 }), false);
  assert.equal(isUnread({ last_reply_at: "2026-01-01 10:00:02.000", seen_at: "2026-01-01 10:00:01.000", unread: 0 }), true);
  assert.equal(isUnread({ last_reply_at: null, seen_at: "2026-01-01 10:00:01.000", unread: 1 }), true);
});

test("archive lasts until the next reply", () => {
  assert.equal(isArchived({ last_reply_at: "2026-01-01 09:00:00", archived_at: "2026-01-01 10:00:00" }), true);
  assert.equal(isArchived({ last_reply_at: "2026-01-01 11:00:00", archived_at: "2026-01-01 10:00:00" }), false);
  assert.equal(isArchived({ last_reply_at: null, archived_at: null }), false);
});

test("sections: working, then needs you, recent, older; starred pins; archived hidden", () => {
  const now = new Date(parseStamp("2026-03-10 15:00:00"));
  const items = [
    item({ id: "old", updatedAt: "2026-03-01 09:00:00" }),
    item({ id: "old-star", updatedAt: "2026-02-01 09:00:00", starred: true }),
    item({ id: "today", updatedAt: new Date(now.getTime() - 60_000).toISOString() }),
    // Recent is a rolling 3 days, so last night (and Friday, on a Monday) doesn't fold at midnight.
    item({ id: "two-days", updatedAt: "2026-03-08 16:00:00" }),
    item({ id: "four-days", updatedAt: "2026-03-06 14:00:00" }),
    item({ id: "reply", unread: true }),
    item({ id: "run", working: true, unread: true }),
    item({ id: "gone", archived: true, unread: true }),
  ];
  const sections = buildSections(items, {}, now);
  assert.deepEqual(sections.map((s) => [s.id, s.items.map((i) => i.id)]), [
    ["needs", ["reply"]],
    ["working", ["run"]],
    ["recent", ["today", "two-days"]],
    ["older", ["old-star", "four-days", "old"]],
  ]);
  assert.deepEqual(buildSections(items, { chip: "archived" }, now).flatMap((s) => s.items.map((i) => i.id)), ["gone"]);
  assert.deepEqual(chipCounts(items), { all: 7, unread: 2, starred: 1, archived: 1 });
});

test("older fold: closed hides all but the open chat; opens to 10, then pages; search ignores it", () => {
  const older = Array.from({ length: 75 }, (_, i) => item({ id: `o${i}` }));
  const closed = olderView(older, { open: false, shown: 10, searching: false, activeId: null });
  assert.deepEqual([closed.open, closed.items.length, closed.pinned, closed.left], [false, 0, null, 75]);
  assert.equal(olderView(older, { open: false, shown: 10, searching: false, activeId: "o40" }).pinned?.id, "o40");
  assert.equal(olderView(older, { open: false, shown: 10, searching: false, activeId: "elsewhere" }).pinned, null);
  const first = olderView(older, { open: true, shown: 10, searching: false, activeId: "o40" });
  assert.deepEqual([first.items.length, first.left, first.pinned], [10, 65, null]);
  assert.equal(olderView(older, { open: true, shown: 60, searching: false, activeId: null }).left, 15);
  const search = olderView(older, { open: false, shown: 10, searching: true, activeId: null });
  assert.deepEqual([search.open, search.items.length], [true, 50]);
});

test("filters: search matches title or preview; scope by project and agent", () => {
  const items = [
    item({ id: "a", title: "Pricing post", projectId: "p1" }),
    item({ id: "b", title: "Other", preview: "the pricing table", agentId: "botley" }),
    item({ id: "c", title: "Unrelated" }),
  ];
  const ids = (f: StateModule.InboxFilter) => buildSections(items, f).flatMap((s) => s.items.map((i) => i.id)).sort();
  assert.deepEqual(ids({ query: "PRICING" }), ["a", "b"]);
  assert.deepEqual(ids({ projectId: "p1" }), ["a"]);
  assert.deepEqual(ids({ agentId: "botley" }), ["b"]);
});

test("server flow: reply → unread → seen → reply → archive → reply brings it back", () => {
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (7, 'a@example.com', 'user')").run();
  db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (8, 'b@example.com', 'user')").run();
  createThread({ id: "t1", title: "Acme report", userId: 7 });
  createThread({ id: "t2", title: "Someone else's", userId: 8 });
  const state = () => listInboxStates(7).find((s) => s.id === "t1")!;
  const stampReply = (at: string) => db.prepare("UPDATE threads SET last_reply_at = ? WHERE id = 't1'").run(at);

  assert.deepEqual(listInboxStates(7).map((s) => s.id), ["t1"], "only the user's own threads");
  assert.equal(state().unread, false, "a thread with no reply is not unread");

  upsertMessage({ id: "m1", threadId: "t1", role: "user", parts: [{ type: "text", text: "Write the report" }] });
  assert.equal(state().unread, false);
  assert.equal(state().preview, "Write the report");
  assert.equal(state().lastRole, "user");

  upsertMessage({ id: "m2", threadId: "t1", role: "assistant", parts: [{ type: "text", text: "Here is **the** report." }] });
  assert.equal(state().unread, true);
  assert.equal(state().preview, "Here is the report.");

  setInboxMark(7, "t1", "seen");
  assert.equal(state().unread, false);
  assert.equal(listInboxStates(8).find((s) => s.id === "t2")?.unread, false, "marks are per user");

  setInboxMark(7, "t1", "unread");
  assert.equal(state().unread, true);
  setInboxMark(7, "t1", "seen");

  stampReply("2999-01-01 00:00:00.000");
  assert.equal(state().unread, true, "a newer reply is unread again");

  setInboxMark(7, "t1", "archive");
  stampReply("2000-01-01 00:00:00.000");
  assert.equal(state().archived, true);
  assert.equal(state().unread, false);
  stampReply("2999-01-01 00:00:00.000");
  assert.equal(state().archived, false, "a reply after archiving returns it to the inbox");

  setInboxMark(7, "t1", "archive");
  setInboxMark(7, "t1", "unarchive");
  assert.equal(state().archived, false);
});

test("client message syncs recompute the preview from the newest message", () => {
  createThread({ id: "t3", title: "Synced", userId: 7 });
  upsertMessage({ id: "m3", threadId: "t3", role: "assistant", parts: [{ type: "text", text: "first answer" }] });
  bulkUpsertMessages("t3", [{ id: "m3", role: "assistant", parts: [{ type: "text", text: "edited answer" }] }]);
  assert.equal(listInboxStates(7).find((s) => s.id === "t3")?.preview, "edited answer");
});

test("each chat reports the model behind its latest reply, else its pinned model", () => {
  const db = getDb();
  createThread({ id: "t4", title: "Pinned", userId: 7, model: "acme-large" });
  createThread({ id: "t5", title: "Auto chat", userId: 7, model: "auto" });
  const model = (id: string) => listInboxStates(7).find((s) => s.id === id)?.model;
  assert.equal(model("t4"), "acme-large", "no reply yet: the chosen model");
  assert.equal(model("t5"), null, "Auto with no reply has nothing to report");

  upsertMessage({ id: "m5", threadId: "t5", role: "assistant", parts: [{ type: "text", text: "hi" }], usage: { model: "acme-small" } });
  assert.equal(model("t5"), "acme-small");
  upsertMessage({ id: "m6", threadId: "t5", role: "assistant", parts: [{ type: "text", text: "again" }] });
  assert.equal(model("t5"), "acme-small", "a reply without usage keeps the last known model");

  // Threads from before the columns existed are filled once at startup.
  createThread({ id: "t6", title: "Old", userId: 7, model: "auto" });
  db.prepare("INSERT INTO messages (id, thread_id, role, parts, usage) VALUES ('m7', 't6', 'assistant', ?, ?)").run(JSON.stringify([{ type: "text", text: "old reply" }]), JSON.stringify({ model: "acme-medium" }));
  db.prepare("INSERT INTO messages (id, thread_id, role, parts) VALUES ('m7b', 't6', 'user', ?)").run(JSON.stringify([{ type: "text", text: "[Context: Interrupted]" }]));
  assert.equal(model("t6"), null, "reads never backfill");
  backfillInboxRows(db);
  assert.equal(model("t6"), "acme-medium");
  assert.equal(listInboxStates(7).find((s) => s.id === "t6")?.preview, "old reply", "the trailing marker is skipped");
});

test("checkpoint/clear markers never become the preview, even after a client sync", () => {
  createThread({ id: "t7", title: "Markers", userId: 7 });
  upsertMessage({ id: "m8", threadId: "t7", role: "assistant", parts: [{ type: "text", text: "the real answer" }] });
  upsertMessage({ id: "m9", threadId: "t7", role: "user", parts: [{ type: "text", text: "[Context: Session ended — stored to memory]\n\nsummary" }] });
  const state = () => listInboxStates(7).find((s) => s.id === "t7")!;
  assert.equal(state().preview, "the real answer");
  assert.equal(state().lastRole, "assistant");

  // The client re-syncs the answer and the marker; the marker is still newest.
  bulkUpsertMessages("t7", [
    { id: "m8", role: "assistant", parts: [{ type: "text", text: "edited answer" }] },
    { id: "m9", role: "user", parts: [{ type: "text", text: "[Context: Session ended — stored to memory]" }] },
  ]);
  assert.equal(state().preview, "edited answer");
  assert.equal(state().lastRole, "assistant");
});

test("writers publish the changed thread; stream reads can be limited to those ids", async () => {
  const { subscribeInbox }: typeof EventsModule = await import("../lib/inbox-events" + ".ts");
  const seen: string[] = [];
  const stop = subscribeInbox((id) => seen.push(id));
  createThread({ id: "t8", title: "Events", userId: 7 });
  upsertMessage({ id: "m10", threadId: "t8", role: "assistant", parts: [{ type: "text", text: "done" }] });
  setInboxMark(7, "t8", "seen");
  upsertMessage({ id: "m11", threadId: "t8", role: "user", parts: [{ type: "text", text: "[Context: Interrupted]" }] });
  stop();
  assert.deepEqual(seen, ["t8", "t8"], "a reply and a mark publish; a marker message doesn't");
  assert.deepEqual(listInboxStates(7, ["t8", "t2"]).map((s) => s.id), ["t8"], "id-limited reads stay owner-scoped");
  assert.deepEqual(listInboxStates(7, []), []);
});

test("search finds archived chats in their own section; browsing still hides them", () => {
  const now = new Date(parseStamp("2026-03-10 15:00:00"));
  const items = [
    item({ id: "live", title: "Video database", updatedAt: "2026-03-10 14:00:00" }),
    item({ id: "old", title: "Video ideas", archived: true }),
    item({ id: "other", title: "Pricing", archived: true }),
  ];
  assert.deepEqual(buildSections(items, {}, now).flatMap((s) => s.items.map((i) => i.id)), ["live"]);
  assert.deepEqual(buildSections(items, { query: "video" }, now).map((s) => [s.id, s.items.map((i) => i.id)]), [
    ["recent", ["live"]],
    ["archived", ["old"]],
  ]);
  assert.deepEqual(buildSections(items, { query: "video", chip: "unread" }, now).flatMap((s) => s.items), [], "other chips keep their meaning");
  assert.deepEqual(buildSections(items, { query: "video", chip: "archived" }, now).flatMap((s) => s.items.map((i) => i.id)), ["old"]);
});

test("queues: Needs you and Working list oldest first and keep their order as rows update", () => {
  const now = new Date(parseStamp("2026-03-10 15:00:00"));
  const items = [
    item({ id: "late-reply", unread: true, updatedAt: "2026-03-10 14:50:00" }),
    item({ id: "early-reply", unread: true, updatedAt: "2026-03-10 14:00:00" }),
    item({ id: "sent-second", working: true, workingSince: parseStamp("2026-03-10 14:40:00"), updatedAt: "2026-03-10 14:59:00" }),
    item({ id: "sent-first", working: true, workingSince: parseStamp("2026-03-10 14:30:00"), updatedAt: "2026-03-10 14:59:30" }),
  ];
  let joined = trackSections(new Map(), items, false, {}, now);
  const ids = (list: Item[], at = now) => buildSections(list, {}, at, { joined }).map((s) => [s.id, s.items.map((i) => i.id)]);
  assert.deepEqual(ids(items), [["needs", ["early-reply", "late-reply"]], ["working", ["sent-first", "sent-second"]]]);
  // A newer update on the first one doesn't bump it; a chat that starts working while watched joins at the back.
  const later = new Date(now.getTime() + 60_000);
  const next = [
    ...items.slice(0, 3).map((i) => (i.id === "early-reply" ? { ...i, working: true, unread: false, updatedAt: "2026-03-10 15:01:00" } : i)),
    { ...items[3], updatedAt: "2026-03-10 15:00:50" },
  ];
  joined = trackSections(joined, next, true, {}, later);
  assert.deepEqual(ids(next, later), [["needs", ["late-reply"]], ["working", ["sent-first", "sent-second", "early-reply"]]]);
});

test("the open chat holds its section and slot until the user moves on; archive still moves it", () => {
  const now = new Date(parseStamp("2026-03-10 15:00:00"));
  const items = [
    item({ id: "a", unread: true, updatedAt: "2026-03-10 14:00:00" }),
    item({ id: "b", unread: true, updatedAt: "2026-03-10 14:10:00" }),
  ];
  let joined = trackSections(new Map(), items, false, {}, now);
  const hold = { id: "a", section: "needs" as const, since: now.getTime() };
  // Opened: seen, then a follow-up started a turn. It stays first in Needs you.
  const opened = [{ ...items[0], unread: false, working: true }, items[1]];
  joined = trackSections(joined, opened, true, {}, now, hold);
  assert.deepEqual(buildSections(opened, {}, now, { joined, hold }).map((s) => [s.id, s.items.map((i) => i.id)]), [["needs", ["a", "b"]]]);
  // Moved on: it lands where it belongs now.
  joined = trackSections(joined, opened, true, {}, now, null);
  assert.deepEqual(buildSections(opened, {}, now, { joined }).map((s) => [s.id, s.items.map((i) => i.id)]), [["needs", ["b"]], ["working", ["a"]]]);
  // Archiving the held chat hides it right away.
  const archived = [{ ...items[0], archived: true }, items[1]];
  assert.deepEqual(buildSections(archived, {}, now, { joined, hold }).flatMap((s) => s.items.map((i) => i.id)), ["b"]);
});

test("the open chat moves up into Working after the grace period, never down to Recent", () => {
  const opened = parseStamp("2026-03-10 15:00:00");
  const at = (ms: number) => new Date(opened + ms);
  const idle = item({ id: "a", updatedAt: "2026-03-10 14:00:00" });
  const other = item({ id: "b", working: true, workingSince: opened - 60_000, updatedAt: "2026-03-10 14:59:00" });
  let { hold } = nextHold(null, idle, at(0));
  assert.equal(hold.section, "recent");
  let joined = trackSections(new Map(), [idle, other], true, {}, at(0), hold);
  // A turn starts right after the click: the row waits out the grace period.
  const working = { ...idle, working: true, workingSince: opened + 500, updatedAt: "2026-03-10 15:00:01" };
  const early = nextHold(hold, working, at(1000));
  assert.equal(early.hold.section, "recent");
  assert.equal(early.recheckAt, opened + HOLD_GRACE_MS);
  // After it, the row joins Working at the back of the queue.
  ({ hold } = nextHold(early.hold, working, at(HOLD_GRACE_MS)));
  assert.equal(hold.section, "working");
  joined = trackSections(joined, [working, other], true, {}, at(HOLD_GRACE_MS), hold);
  assert.deepEqual(buildSections([working, other], {}, at(HOLD_GRACE_MS), { joined, hold }).map((s) => [s.id, s.items.map((i) => i.id)]), [["working", ["b", "a"]]]);
  // The turn ends while it's still open: it stays in Working instead of dropping to Recent.
  const done = { ...working, working: false, workingSince: null };
  const after = nextHold(hold, done, at(60_000));
  assert.equal(after.hold.section, "working");
  assert.equal(after.recheckAt, null);
  // Opening another chat takes a fresh hold.
  assert.equal(nextHold(hold, other, at(61_000)).hold.id, "b");
});

test("the open chat waits to move up while the pointer is over the inbox, then for the grace after it leaves", () => {
  const opened = parseStamp("2026-03-10 15:00:00");
  const at = (ms: number) => new Date(opened + ms);
  const idle = item({ id: "a", updatedAt: "2026-03-10 14:00:00" });
  const working = { ...idle, working: true, workingSince: opened + 500 };
  const { hold } = nextHold(null, idle, at(0), { inside: true, leftAt: 0 });
  // Still hovering the inbox well past the grace: no move, no timer.
  assert.deepEqual(nextHold(hold, working, at(10_000), { inside: true, leftAt: 0 }), { hold, recheckAt: null });
  // Pointer left at 10s: the move waits until 13s, then goes through.
  const left = { inside: false, leftAt: opened + 10_000 };
  assert.equal(nextHold(hold, working, at(11_000), left).recheckAt, opened + 10_000 + HOLD_GRACE_MS);
  assert.equal(nextHold(hold, working, at(10_000 + HOLD_GRACE_MS), left).hold.section, "working");
});

test("a reload with a chat open: rows first seen without live state keep their reload order once it lands", () => {
  const now = new Date(parseStamp("2026-03-10 15:00:00"));
  const live = [
    item({ id: "open", working: true, workingSince: parseStamp("2026-03-10 14:30:00"), updatedAt: "2026-03-10 14:59:00" }),
    item({ id: "other", working: true, workingSince: parseStamp("2026-03-10 14:40:00"), updatedAt: "2026-03-10 14:58:00" }),
  ];
  // Before the inbox loads every row looks idle; the client takes no hold yet (inbox.loaded is false).
  const placeholder = live.map((i) => ({ ...i, working: false, workingSince: null }));
  let joined = trackSections(new Map(), placeholder, false, {}, now, null);
  // Live state arrives in the same render that flips loaded, still unseeded: rows join at their own timestamps.
  joined = trackSections(joined, live, false, {}, now, null);
  // Now the hold is taken from live state, and releasing it keeps send order.
  const hold = { id: "open", section: "working" as const, since: now.getTime() };
  joined = trackSections(joined, live, true, {}, now, hold);
  assert.deepEqual(buildSections(live, {}, now, { joined, hold }).map((s) => [s.id, s.items.map((i) => i.id)]), [["working", ["open", "other"]]]);
  joined = trackSections(joined, live, true, {}, now, null);
  assert.deepEqual(buildSections(live, {}, now, { joined }).map((s) => [s.id, s.items.map((i) => i.id)]), [["working", ["open", "other"]]]);
});

test("avatar state follows the same precedence as the sections", () => {
  const cases: Array<[Partial<Item>, ReturnType<typeof avatarStateOf>]> = [
    [{ blocked: true, working: true, unread: true }, "blocked"],
    [{ working: true, unread: true }, "working"],
    [{ unread: true }, "needs"],
    [{}, null],
  ];
  for (const [over, want] of cases) {
    const it = item({ ...over, updatedAt: new Date().toISOString() });
    assert.equal(avatarStateOf(it), want);
    assert.equal(sectionOf(it), want ?? "recent");
  }
});

test("blocked pulse: fires when a chat seen working becomes blocked, even after its row remounts", () => {
  const tracker = createBlockedTracker();
  assert.equal(tracker.note("a", "blocked"), false, "first sight (page load) is not a change");
  assert.equal(tracker.note("b", "working"), false);
  // The row unmounts under Working and mounts under Blocked; the tracker outlives both.
  assert.equal(tracker.note("b", "blocked"), true);
  assert.equal(tracker.note("b", "blocked"), false, "a re-render while blocked doesn't pulse again");
  assert.equal(tracker.note("b", "needs"), false);
  assert.equal(tracker.note("b", "blocked"), true);
});

test("isStale fades unstarred rows past FRESH_MS", () => {
  const now = parseStamp("2026-01-01 12:00:00");
  const at = (ms: number) => new Date(now - ms).toISOString();
  assert.equal(isStale({ updatedAt: at(FRESH_MS - 60_000), starred: false }, now), false);
  assert.equal(isStale({ updatedAt: at(FRESH_MS + 60_000), starred: false }, now), true);
  assert.equal(isStale({ updatedAt: at(FRESH_MS + 60_000), starred: true }, now), false);
  assert.equal(isStale({ updatedAt: "not a date", starred: false }, now), false);
});

test("waiting count: decision cards plus Blocked and Needs you chats, counted once per chat", async () => {
  const { waitingCount, waitsOnYou }: typeof StateModule = await import("../lib/inbox-state" + ".ts");
  const items = [
    item({ id: "a", unread: true }),
    item({ id: "b", blocked: true, working: true }),
    item({ id: "c", working: true }),
    item({ id: "d", pendingDecisions: 2, unread: true }),
    item({ id: "e", pendingDecisions: 1 }),
    item({ id: "f", unread: true, archived: true, pendingDecisions: 3 }),
    item({ id: "g", blocked: true, managed: true }),
    item({ id: "h", unread: true, managed: true }),
    item({ id: "i", unread: true, pinned: true }),
  ];
  assert.equal(waitingCount(items), 1 + 1 + 2 + 1 + 1);
  assert.equal(waitingCount([]), 0);
  // Same rule as the Blocked and Needs you sections.
  for (const it of items) {
    if (it.pinned || it.archived) continue;
    assert.equal(waitsOnYou(it), ["blocked", "needs"].includes(sectionOf(it)), it.id);
  }
});

test("attention change: a new decision card, or a chat entering Blocked", async () => {
  const { attentionChange }: typeof StateModule = await import("../lib/inbox-state" + ".ts");
  const row = { archived: false, blocked: false, managed: false, pendingDecisions: 0 };
  assert.equal(attentionChange(row, { ...row, pendingDecisions: 1 }), "decision");
  assert.equal(attentionChange(undefined, { ...row, pendingDecisions: 1 }), "decision");
  assert.equal(attentionChange({ ...row, pendingDecisions: 2 }, { ...row, pendingDecisions: 1 }), null);
  assert.equal(attentionChange(row, { ...row, blocked: true }), "blocked");
  assert.equal(attentionChange({ ...row, blocked: true }, { ...row, blocked: true }), null);
  // A managed worker's block goes to its orchestrator first; it needs the person once it resurfaces.
  assert.equal(attentionChange(row, { ...row, blocked: true, managed: true }), null);
  assert.equal(attentionChange({ ...row, blocked: true, managed: true }, { ...row, blocked: true }), "blocked");
  assert.equal(attentionChange(row, { ...row, blocked: true, archived: true }), null);
  assert.equal(attentionChange(row, row), null);
});
