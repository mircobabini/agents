import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hashMessageParts,
  hashedPartsSize,
  slimMessagesForSend,
  rehydrateHistoryStubs,
  ackPersistedMessages,
  getPersistedHashes,
  persistMessagesToDb,
  PERSIST_BATCH_BYTES,
} from "../lib/chat-history-stubs.ts";

const textParts = (text: string) => [{ type: "text", text }];

test("hashMessageParts is stable for equal content, differs on change", () => {
  const a = textParts("hello");
  const b = textParts("hello");
  const c = textParts("goodbye");
  assert.equal(hashMessageParts(a), hashMessageParts(b));
  assert.notEqual(hashMessageParts(a), hashMessageParts(c));
  // WeakMap cache path: same object hashes identically twice
  assert.equal(hashMessageParts(a), hashMessageParts(a));
});

test("hashedPartsSize recovers the serialized length", () => {
  const parts = textParts("hello");
  assert.equal(hashedPartsSize(hashMessageParts(parts)), JSON.stringify(parts).length);
});

test("slimMessagesForSend stubs acked messages but never the last one", () => {
  const msgs = [
    { id: "m1", role: "user", parts: textParts("q1") },
    { id: "m2", role: "assistant", parts: textParts("a1") },
    { id: "m3", role: "user", parts: textParts("q2") },
  ];
  const acked = new Map<string, string>([
    ["m1", hashMessageParts(msgs[0].parts)],
    ["m2", hashMessageParts(msgs[1].parts)],
    ["m3", hashMessageParts(msgs[2].parts)],
  ]);
  const slim = slimMessagesForSend(msgs, acked);
  assert.deepEqual(slim[0], { id: "m1", role: "user", historyRef: true });
  assert.deepEqual(slim[1], { id: "m2", role: "assistant", historyRef: true });
  // Last message always ships in full, even when acked
  assert.equal(slim[2], msgs[2]);
});

test("slimMessagesForSend keeps messages whose parts changed since ack", () => {
  const msgs = [
    { id: "m1", role: "assistant", parts: textParts("streamed further than the ack") },
    { id: "m2", role: "user", parts: textParts("next") },
  ];
  const acked = new Map<string, string>([["m1", hashMessageParts(textParts("partial"))]]);
  const slim = slimMessagesForSend(msgs, acked);
  assert.equal(slim[0], msgs[0]);
});

test("slimMessagesForSend without acked map is a no-op", () => {
  const msgs = [
    { id: "m1", role: "user", parts: textParts("q") },
    { id: "m2", role: "assistant", parts: textParts("a") },
  ];
  assert.equal(slimMessagesForSend(msgs, undefined), msgs);
});

test("rehydrateHistoryStubs restores role and parts from DB rows", () => {
  const dbRows = new Map([
    ["m1", { role: "user", parts: JSON.stringify(textParts("original question")) }],
    ["m2", { role: "assistant", parts: JSON.stringify([{ type: "tool-readFile", output: { content: "big file" } }]) }],
  ]);
  const incoming = [
    { id: "m1", role: "user", historyRef: true },
    { id: "m2", role: "assistant", historyRef: true },
    { id: "m3", role: "user", parts: textParts("new message") },
  ];
  const out = rehydrateHistoryStubs(incoming, dbRows);
  assert.deepEqual(out[0], { id: "m1", role: "user", parts: textParts("original question") });
  assert.deepEqual(
    (out[1] as { parts: unknown }).parts,
    [{ type: "tool-readFile", output: { content: "big file" } }],
  );
  // Non-stub messages pass through untouched
  assert.equal(out[2], incoming[2]);
});

test("rehydrateHistoryStubs takes role from the DB row, not the stub", () => {
  const dbRows = new Map([["m1", { role: "user", parts: JSON.stringify(textParts("hello")) }]]);
  const out = rehydrateHistoryStubs(
    [{ id: "m1", role: "system", historyRef: true }],
    dbRows,
  );
  assert.equal((out[0] as { role: string }).role, "user");
});

test("rehydrateHistoryStubs tolerates a stub missing from the DB", () => {
  const out = rehydrateHistoryStubs(
    [{ id: "ghost", role: "user", historyRef: true }],
    new Map(),
  );
  assert.deepEqual((out[0] as { parts: unknown }).parts, []);
});

test("slim → rehydrate round-trips the conversation", () => {
  const msgs = [
    { id: "m1", role: "user", parts: textParts("q1") },
    { id: "m2", role: "assistant", parts: [{ type: "reasoning", text: "hmm" }, ...textParts("a1")] },
    { id: "m3", role: "user", parts: textParts("q2") },
  ];
  const acked = new Map(msgs.map((m) => [m.id, hashMessageParts(m.parts)]));
  const dbRows = new Map(msgs.map((m) => [m.id, { role: m.role, parts: JSON.stringify(m.parts) }]));
  const out = rehydrateHistoryStubs(slimMessagesForSend(msgs, acked), dbRows);
  assert.deepEqual(out, msgs);
});

function fakeFetch(calls: Array<{ url: string; messages: Array<{ id: string }> }>, ok = true) {
  return async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), messages: JSON.parse(String(init?.body)).messages });
    return { ok } as Response;
  };
}

test("persistMessagesToDb sends only unacked messages and acks on success", async () => {
  const threadId = `t-delta-${Math.random()}`;
  const msgs = [
    { id: "m1", role: "user", parts: textParts("q1") },
    { id: "m2", role: "assistant", parts: textParts("a1") },
  ];
  ackPersistedMessages(threadId, [msgs[0]]);

  const calls: Array<{ url: string; messages: Array<{ id: string }> }> = [];
  await persistMessagesToDb(threadId, msgs, fakeFetch(calls) as typeof fetch);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].messages.map((m) => m.id), ["m2"]);
  assert.equal(calls[0].url, `/api/threads/${threadId}/messages`);

  // Second run: everything acked, no request at all
  await persistMessagesToDb(threadId, msgs, fakeFetch(calls) as typeof fetch);
  assert.equal(calls.length, 1);
});

test("persistMessagesToDb does not ack on failure and retries next run", async () => {
  const threadId = `t-fail-${Math.random()}`;
  const msgs = [{ id: "m1", role: "user", parts: textParts("q1") }];

  const failed: Array<{ url: string; messages: Array<{ id: string }> }> = [];
  await persistMessagesToDb(threadId, msgs, fakeFetch(failed, false) as typeof fetch);
  assert.equal(failed.length, 1);
  assert.equal(getPersistedHashes(threadId).size, 0);

  const ok: Array<{ url: string; messages: Array<{ id: string }> }> = [];
  await persistMessagesToDb(threadId, msgs, fakeFetch(ok) as typeof fetch);
  assert.equal(ok.length, 1);
  assert.deepEqual(ok[0].messages.map((m) => m.id), ["m1"]);
});

test("persistMessagesToDb splits oversized deltas into batches", async () => {
  const threadId = `t-batch-${Math.random()}`;
  const big = "x".repeat(Math.ceil(PERSIST_BATCH_BYTES / 2));
  const msgs = [
    { id: "m1", role: "assistant", parts: textParts(big) },
    { id: "m2", role: "assistant", parts: textParts(big) },
    { id: "m3", role: "assistant", parts: textParts(big) },
  ];
  const calls: Array<{ url: string; messages: Array<{ id: string }> }> = [];
  await persistMessagesToDb(threadId, msgs, fakeFetch(calls) as typeof fetch);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.flatMap((c) => c.messages.map((m) => m.id)), ["m1", "m2", "m3"]);
  assert.equal(getPersistedHashes(threadId).size, 3);
});
