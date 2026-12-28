// Long messages to a session: the limit is checked with its numbers, a message too long to paste reaches a
// local session as a file, and a send the server didn't confirm stays recoverable in the browser.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as HerdrModule from "../lib/sessions/herdr";
import type * as ServiceModule from "../lib/sessions/service";
import type * as UnsentModule from "../lib/unsent-messages";

const tmp = mkdtempSync(join(tmpdir(), "long-messages-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
// A team server: sessions run as another unix user, files go through the run-as helper (fake sudo in tests).
const teamRoot = join(tmp, "team-work");
mkdirSync(teamRoot, { recursive: true });
mkdirSync(join(tmp, "etc"), { recursive: true });
// The helper trusts the roots file only when no one else can write it or its folder (umask may say otherwise).
chmodSync(join(tmp, "etc"), 0o755);
writeFileSync(join(tmp, "etc", "workspace-roots"), `${teamRoot}\n`);
chmodSync(join(tmp, "etc", "workspace-roots"), 0o644);
process.env.WORKSPACE_FILES_HELPER_ROOTS = join(tmp, "etc", "workspace-roots");
process.env.STRANGER_AGENTS_SUDO = fileURLToPath(new URL("./fixtures/fake-sudo.mjs", import.meta.url));
(process.env as Record<string, string>).NODE_ENV = "test";
const helper = fileURLToPath(new URL("../bin/workspace-files-helper.mjs", import.meta.url));
register("../scripts/test-ts-loader.mjs", import.meta.url);
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [{ id: "claude", label: "Claude Code", kind: "claude", models: [] }],
  servers: {
    far: { url: "http://far.example:7000", key: "k".repeat(40) },
    team: { socket: join(tmp, "team.sock"), defaultCwd: teamRoot, runAs: "acme-team", fileHelper: helper },
  },
}));
process.chdir(tmp);

const herdr: typeof HerdrModule = await import("../lib/sessions/herdr" + ".js");
const svc: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const limits = await import("../lib/sessions/limits" + ".js");
const { getDb, createThread, getAttachment } = await import("../lib/db" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

getDb().prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'a@example.com', 'admin')").run();
const thread = createThread({ userId: 1 });

test("one paste: 120,000 bytes locally (bytes, not characters), 16k characters on a remote host", () => {
  assert.equal(herdr.promptTooLong("a".repeat(120_000)), null);
  assert.match(herdr.promptTooLong("a".repeat(120_001)) ?? "", /^Message is 120,001 bytes; one terminal paste takes up to 120,000\.$/);
  // 40,001 three-byte characters are 120,003 bytes.
  assert.match(herdr.promptTooLong("€".repeat(40_001)) ?? "", /120,003 bytes/);
  assert.equal(herdr.promptTooLong("a".repeat(15_999), { remote: {} }), null);
  assert.match(herdr.promptTooLong("a".repeat(16_000), { remote: {} }) ?? "", /16,000 characters; sessions on a remote herdr host take up to 15,999/);
});

test("a message that fits goes as typed; a longer one goes as a file in the chat's uploads", async () => {
  const short = "hello\nthere";
  assert.equal(await svc.deliverableMessage(thread.id, short, null), short);
  const dictation = Array.from({ length: 2000 }, (_, i) => `Line ${i}: a long dictated thought, word after word.`).join("\n");
  assert.ok(Buffer.byteLength(dictation) > limits.INLINE_PROMPT_BYTES);
  const pointer = await svc.deliverableMessage(thread.id, dictation, null);
  const m = /^\[My message is ([\d,]+) characters, too long to paste into the terminal, so it is saved in a file\. Read the whole file and treat its contents as my message: (\S+)\]$/.exec(pointer);
  assert.ok(m, pointer);
  assert.equal(m[1], dictation.length.toLocaleString("en-US"));
  assert.equal(readFileSync(m[2], "utf8"), dictation, "the file holds the message byte for byte");
  const id = m[2].match(/long-message-(\w+)\.md$/)![1];
  assert.equal(getAttachment(id)?.thread_id, thread.id, "tracked as the chat's attachment, so it goes with the chat");
});

test("over the limit is refused with both numbers; a remote host has no file fallback", async () => {
  const huge = "x".repeat(limits.MAX_SESSION_MESSAGE_CHARS + 1);
  await assert.rejects(svc.deliverableMessage(thread.id, huge, null), (e: { status?: number; code?: string; message?: string }) =>
    e.status === 413 && e.code === "text_too_long" && e.message === "Message is 200,001 characters; sessions take up to 200,000. Shorten it or split it into two messages.");
  assert.equal(await svc.deliverableMessage(thread.id, "y".repeat(15_000), "far"), "y".repeat(15_000));
  await assert.rejects(svc.deliverableMessage(thread.id, "y".repeat(20_000), "far"), (e: { status?: number; message?: string }) =>
    e.status === 413 && /20,000 characters; sessions on a remote herdr host take up to 15,800/.test(e.message ?? ""));
  // Dialog answers switch to a file sooner (one typed line), and say "Answer".
  const answer = await svc.deliverableMessage(thread.id, "z".repeat(9000), null, { inlineBytes: 8000, what: "answer" });
  assert.match(answer, /^\[My answer is 9,000 characters, .* treat its contents as my answer: \S+long-answer-\w+\.md\]$/);
});

test("unsent messages: kept until the server confirms, failures keep their reason, a reload's leftovers show", async () => {
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} };
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  const u: typeof UnsentModule = await import("../lib/unsent-messages" + ".ts");
  let changes = 0;
  const off = u.subscribeUnsent(() => { changes++; });
  u.beginSend("session:t1", "a", "first long message");
  u.beginSend("session:t1", "b", "second");
  u.beginSend("session:t2", "c", "other chat");
  assert.deepEqual(u.unsentFor("session:t1").map((r) => [r.id, r.sending]), [["a", true], ["b", true]]);
  u.sendSucceeded("b");
  u.sendFailed("a", "Message is 9 bytes; …");
  assert.deepEqual(u.unsentFor("session:t1").map((r) => [r.id, r.sending, r.error, r.text]), [["a", false, "Message is 9 bytes; …", "first long message"]]);
  // What a reload sees: the same storage, a fresh page with nothing in flight.
  const raw = [...store.values()][0];
  assert.ok(raw.includes("other chat"));
  u.discardUnsent("a");
  assert.deepEqual(u.unsentFor("session:t1"), []);
  assert.equal(u.unsentFor("session:t2").length, 1);
  assert.ok(changes >= 5);
  off();
});

test("a chat id that could leave the uploads dir is refused, at creation and when writing", async () => {
  const { isValidThreadId } = await import("../lib/thread-id" + ".ts");
  for (const bad of ["../x", "a/b", "..", "", "x".repeat(65), "a b", "a\u0000b"]) assert.equal(isValidThreadId(bad), false, JSON.stringify(bad));
  for (const ok of ["abc123", "lpt-1_x", "3f2a1b4c-9d8e-4f00-a1b2-c3d4e5f60718"]) assert.equal(isValidThreadId(ok), true, ok);
  assert.throws(() => createThread({ id: "../../escape", userId: 1 }), /Invalid thread id/);
  // An older row with a bad id (made before the check) still can't write outside.
  const big = "w".repeat(limits.INLINE_PROMPT_BYTES + 1);
  await assert.rejects(svc.deliverableMessage("../../escape", big, null), (e: { status?: number; code?: string }) => e.status === 400 && e.code === "invalid_thread");
  await assert.rejects(svc.deliverableMessage("..", big, null), (e: { code?: string }) => e.code === "invalid_thread");
});

test("on a remote host, the sender tag and turn-1 briefing come off the room for the message", async () => {
  const briefing = "B".repeat(3000);
  const wrap = (t: string) => `[Orchestrator mode — threadId=x]\n${briefing}\n[End orchestrator context]\n\n[From Alex] ${t}`;
  const extra = svc.wrapperOverhead("hello", wrap);
  assert.equal(extra.chars, wrap("hello").length - 5);
  // 14,000 fits alone (15,800), but not with ~3k of briefing in front: refused up front, not dropped after the start.
  assert.equal(await svc.deliverableMessage(thread.id, "y".repeat(14_000), "far"), "y".repeat(14_000));
  await assert.rejects(svc.deliverableMessage(thread.id, "y".repeat(14_000), "far", { extra }), (e: { status?: number; message?: string }) =>
    e.status === 413 && /14,000 characters; sessions on a remote herdr host take up to 12,7\d\d \(after 3,\d{3} characters of session briefing\)/.test(e.message ?? ""));
  // A dialog answer through "Chat about this" is checked the same way, without writing anything.
  assert.throws(() => svc.checkMessageLength("y".repeat(16_000), "far"), (e: { status?: number }) => e.status === 413);
  assert.doesNotThrow(() => svc.checkMessageLength("y".repeat(100), "far"));
});

test("a team server (runAs) gets the long message inside its workspace, written as its own user", async () => {
  const ws = { id: "ws-team", name: "Team", kind: "linked", root_path: teamRoot, meta: JSON.stringify({ sessions: { server: "team", harnesses: [{ id: "claude" }], default: "claude" } }) };
  const text = "t".repeat(limits.INLINE_PROMPT_BYTES + 10);
  const pointer = await svc.deliverableMessage(thread.id, text, "team", { workspace: ws as never });
  const m = /treat its contents as my message: (\S+)\]$/.exec(pointer);
  assert.ok(m, pointer);
  assert.ok(m[1].startsWith(join(teamRoot, "long-messages", "long-message-")), m[1]);
  assert.equal(readFileSync(m[1], "utf8"), text);
});

test("failed send: back into an empty box, never over newer text, nothing to do when it never left", async () => {
  const { afterFailedSend } = await import("../lib/send-recovery" + ".ts");
  assert.equal(afterFailedSend({ onScreen: true, current: "", sent: "long", keptInBox: false }), "restore");
  assert.equal(afterFailedSend({ onScreen: true, current: "  ", sent: "long", keptInBox: false }), "restore");
  assert.equal(afterFailedSend({ onScreen: true, current: "typed meanwhile", sent: "long", keptInBox: false }), "row");
  assert.equal(afterFailedSend({ onScreen: false, current: "", sent: "long", keptInBox: false }), "row");
  assert.equal(afterFailedSend({ onScreen: true, current: "long", sent: "long", keptInBox: true }), "nothing");
  assert.equal(afterFailedSend({ onScreen: true, current: "long plus more", sent: "long", keptInBox: true }), "row");
});

test("outbox under a storage quota: oldest go first, the newest is kept in memory, failures always leave a row", async () => {
  const store = new Map<string, string>();
  let quota = 2_000_000; // characters of value, like a ~5 MB UTF-16 browser quota
  (globalThis as Record<string, unknown>).window ??= { addEventListener() {}, removeEventListener() {} };
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      const used = [...store.entries()].reduce((n, [key, val]) => n + (key === k ? 0 : val.length), 0);
      if (used + v.length > quota) { const e = new Error("quota"); e.name = "QuotaExceededError"; throw e; }
      store.set(k, v);
    },
    removeItem: (k: string) => { store.delete(k); },
  };
  const u: typeof UnsentModule = await import("../lib/unsent-messages" + ".ts");
  const big = (c: string) => c.repeat(200_000);
  const storedIds = () => JSON.parse([...store.values()].find((v) => v.startsWith("[")) ?? "[]").map((m: { id: string }) => m.id);
  // Size cap: six 200k failures store only the newest five (1,000,000 characters); the oldest stays listed from memory.
  for (const c of "abcdef") { u.beginSend("session:q", c, big(c)); u.sendFailed(c, "x"); }
  assert.deepEqual(storedIds(), ["b", "c", "d", "e", "f"]);
  assert.deepEqual(u.unsentFor("session:q").map((r) => r.id), ["a", "b", "c", "d", "e", "f"]);
  assert.deepEqual(u.trimForStorage([{ id: "huge", key: "k", text: "z".repeat(1_500_000), at: Date.now() }]).map((m) => m.id), ["huge"], "the newest stays even alone over the cap");
  // Quota: storage holds less than the list; the oldest are evicted until the write fits.
  quota = 700_000;
  assert.equal(u.beginSend("session:q", "g", big("g")), true);
  const stored = storedIds();
  assert.ok(stored.includes("g") && stored.length <= 3, String(stored));
  assert.deepEqual(u.unsentFor("session:q").map((r) => r.id).slice(-1), ["g"], "evicted ones stay listed from memory");
  // Nothing fits: beginSend says so (the caller then keeps the text in the box), and the row still shows from memory.
  quota = 10;
  assert.equal(u.beginSend("session:q", "h", big("h")), false);
  u.sendFailed("h", "offline", { key: "session:q", text: big("h") });
  assert.ok(u.unsentFor("session:q").some((r) => r.id === "h" && r.error === "offline" && !r.sending));
  // A failure whose copy was never stored (or evicted) is put back from what the composer passes.
  quota = 2_000_000;
  for (const r of u.unsentFor("session:q")) u.discardUnsent(r.id);
  u.sendFailed("lost", "Message is …", { key: "session:q", text: "the dictation" });
  assert.deepEqual(u.unsentFor("session:q").map((r) => [r.id, r.text]), [["lost", "the dictation"]]);
  // A files-only send has no text: no "(0 characters)" row.
  u.sendFailed("files-only", "nope", { key: "session:q", text: "" });
  u.sendFailed("files-only-2", "nope");
  assert.equal(u.unsentFor("session:q").length, 1);
});

test("a shell session takes one paste of up to 100,000 bytes, never a file pointer", async () => {
  assert.equal(svc.isShellHarness("shell"), true);
  assert.equal(svc.isShellHarness("claude"), false);
  const fits = "s".repeat(limits.INLINE_PROMPT_BYTES);
  assert.equal(await svc.deliverableMessage(thread.id, fits, null, { shell: true }), fits);
  const before = (getDb().prepare("SELECT COUNT(*) AS n FROM attachments WHERE thread_id = ?").get(thread.id) as { n: number }).n;
  // 40,000 three-byte characters: 120,000 bytes, well under the character limit.
  await assert.rejects(svc.deliverableMessage(thread.id, "€".repeat(40_000), null, { shell: true }), (e: { status?: number; code?: string; message?: string }) =>
    e.status === 413 && e.code === "text_too_long"
    && e.message === "Message is 120,000 bytes; a shell session takes up to 100,000 at once (a longer message would go as a file, and a shell would run the pointer as a command). Shorten it or split it into two messages.");
  assert.equal((getDb().prepare("SELECT COUNT(*) AS n FROM attachments WHERE thread_id = ?").get(thread.id) as { n: number }).n, before, "no file written");
  // The sender tag counts: 99,990 bytes plus a 20-byte tag is over.
  await assert.rejects(svc.deliverableMessage(thread.id, "s".repeat(99_990), null, { shell: true, extra: { chars: 20, bytes: 20 } }), (e: { status?: number }) => e.status === 413);
});

test("upload folders come only from plain chat ids that stay inside the root", async () => {
  const { threadDirIn } = await import("../lib/thread-id" + ".ts");
  const root = join(tmp, "uploads-root");
  assert.equal(threadDirIn(root, "abc_DEF-1"), join(root, "abc_DEF-1"));
  for (const bad of ["..", "%2e%2e", "../x", "a/b", "", ".", "x".repeat(65), null]) assert.equal(threadDirIn(root, bad), null, String(bad));
});

test("a runAs server never falls back to the app's uploads when the session's workspace has no folder", async () => {
  const long = "r".repeat(limits.INLINE_PROMPT_BYTES + 1);
  await assert.rejects(svc.deliverableMessage(thread.id, long, "team", { workspace: null }), (e: { status?: number; code?: string; message?: string }) =>
    e.status === 409 && e.code === "no_workspace_folder" && /100,001 characters/.test(e.message ?? ""));
});
