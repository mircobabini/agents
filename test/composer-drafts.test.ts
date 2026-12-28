// Per-chat composer drafts (lib/composer-drafts.ts) over a stub localStorage.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type * as DraftsModule from "../lib/composer-drafts";
import type * as StorageModule from "../lib/user-storage";

register("../scripts/test-ts-loader.mjs", import.meta.url);

const store = new Map<string, string>();
Object.assign(globalThis, {
  window: globalThis,
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  },
});

const { loadDraft, loadDraftPastes, saveDraft, clearDraft, sessionDraftKey, draftThreadIds }: typeof DraftsModule = await import("../lib/composer-drafts" + ".ts");
const { setStorageUser }: typeof StorageModule = await import("../lib/user-storage" + ".ts");

test("drafts are kept per chat and per user", () => {
  setStorageUser("a@example.com");
  saveDraft("t1", "half a thought");
  saveDraft("t2", "other chat");
  assert.equal(loadDraft("t1"), "half a thought");
  assert.equal(loadDraft("t2"), "other chat");
  assert.equal(loadDraft("t3"), "");
  setStorageUser("b@example.com");
  assert.equal(loadDraft("t1"), "");
  setStorageUser("a@example.com");
});

test("sending (empty text) clears the draft", () => {
  saveDraft("t1", "x");
  saveDraft("t1", "   ");
  assert.equal(loadDraft("t1"), "");
  saveDraft("t2", "y");
  clearDraft("t2");
  assert.equal(loadDraft("t2"), "");
});

test("session drafts don't collide with chat drafts", () => {
  saveDraft("t9", "chat");
  saveDraft(sessionDraftKey("t9"), "session");
  assert.equal(loadDraft("t9"), "chat");
  assert.equal(loadDraft(sessionDraftKey("t9")), "session");
  assert.ok(draftThreadIds().includes("t9"));
  assert.equal(draftThreadIds().includes(sessionDraftKey("t9")), false);
  saveDraft("blankish", "   ");
  assert.equal(draftThreadIds().includes("blankish"), false);
});

test("stale drafts are pruned and corrupt storage is ignored", () => {
  store.set("a@example.com::agents-composer-drafts", JSON.stringify({ old: { text: "old", at: Date.now() - 40 * 86400000 } }));
  saveDraft("fresh", "new");
  assert.equal(loadDraft("old"), "");
  assert.equal(loadDraft("fresh"), "new");
  store.set("a@example.com::agents-composer-drafts", "{not json");
  assert.equal(loadDraft("fresh"), "");
  saveDraft("fresh", "again");
  assert.equal(loadDraft("fresh"), "again");
  store.set("a@example.com::agents-composer-drafts", JSON.stringify({ nul: null, notext: { at: Date.now() }, ok: { text: "kept", at: Date.now() } }));
  assert.deepEqual(draftThreadIds(), ["ok"]);
});

test("drafts keep only the paste texts their placeholders still reference", () => {
  setStorageUser("a@example.com");
  const pastes = new Map([[1, "long one"], [2, "long two"]]);
  saveDraft("p1", "see [Pasted text #2 +40 lines] please", pastes);
  assert.deepEqual([...loadDraftPastes("p1")], [[2, "long two"]]);
  // A save without pastes keeps the stored ones the text still uses.
  saveDraft("p1", "see [Pasted text #2 +40 lines] please, thanks");
  assert.deepEqual([...loadDraftPastes("p1")], [[2, "long two"]]);
  saveDraft("p1", "never mind");
  assert.equal(loadDraftPastes("p1").size, 0);
  clearDraft("p1");
});

test("a session draft keeps its pastes across a switch, so the send expands them", async () => {
  setStorageUser("a@example.com");
  const { collapsePaste, expandPastes } = await import("../lib/paste-chips" + ".ts") as typeof import("../lib/paste-chips");
  const key = sessionDraftKey("t-session");
  const pastes = new Map<number, string>();
  const long = Array(12).fill("log line").join("\n");
  const chip = collapsePaste(pastes, long) as string;
  saveDraft(key, `look at ${chip}`, pastes);
  // Remount (switching chats and back) reads both back.
  const restored = loadDraftPastes(key);
  assert.equal(expandPastes(loadDraft(key), restored), `look at ${long}`);
  // Deleting the placeholder drops its paste.
  saveDraft(key, "look at", restored);
  assert.equal(loadDraftPastes(key).size, 0);
  clearDraft(key);
});

test("a draft storage refuses (quota) survives in memory until sent", () => {
  const ls = (globalThis as unknown as { localStorage: { setItem: (k: string, v: string) => void } }).localStorage;
  const real = ls.setItem;
  ls.setItem = () => { throw new Error("QuotaExceededError"); };
  try {
    assert.equal(saveDraft("full", "typed before switching"), false);
    assert.equal(loadDraft("full"), "typed before switching");
    assert.ok(draftThreadIds().includes("full"));
  } finally {
    ls.setItem = real;
  }
  clearDraft("full");
  assert.equal(loadDraft("full"), "");
});
