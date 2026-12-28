import { test } from "node:test";
import assert from "node:assert/strict";
import { NEW_CHAT_PROMPT_MAX, chatLinkUrl, clearNewChatStash, decodeNavHash, decodeNewChatHash, encodeNavHash, newChatLinkUrl, pendingNewChatHash, stashNewChatHash } from "../lib/nav-hash.ts";

test("chatLinkUrl round-trips through decodeNavHash", () => {
  const url = new URL(chatLinkUrl("abc123-XYZ_9", "https://agents.example.com"));
  assert.equal(url.origin, "https://agents.example.com");
  assert.equal(url.pathname, "/");
  assert.deepEqual(decodeNavHash(url.hash), { view: "chat", threadId: "abc123-XYZ_9" });
});

test("encodeNavHash and decodeNavHash agree on views", () => {
  for (const view of ["projects", "settings", "my-plugin", "apps"]) {
    assert.deepEqual(decodeNavHash(encodeNavHash({ view })), { view });
  }
  assert.deepEqual(decodeNavHash(encodeNavHash({ view: "apps", appId: "slate" })), { view: "apps", appId: "slate" });
  assert.deepEqual(decodeNavHash("#apps/../bad"), { view: "apps" });
  assert.deepEqual(decodeNavHash(""), { view: "chat" });
});

test("decodeNewChatHash reads workspace and prompt, and round-trips newChatLinkUrl", () => {
  const prompt = "Read ~/notes/feedback-sweep-2026-12-25.md & walk me through it.\nLine two: 100% + more";
  const url = new URL(newChatLinkUrl("https://agents.example.com", { workspaceId: "wsdev0001", prompt }));
  assert.equal(url.pathname, "/");
  assert.ok(!url.hash.includes("+"), "spaces encode as %20 so every client decodes them the same way");
  assert.deepEqual(decodeNewChatHash(url.hash), { workspaceId: "wsdev0001", prompt });
  assert.deepEqual(decodeNewChatHash("#new"), { workspaceId: null, prompt: "" });
  assert.deepEqual(decodeNewChatHash("#new?prompt=hi"), { workspaceId: null, prompt: "hi" });
});

test("decodeNewChatHash ignores other hashes and bad workspace ids, and caps the prompt", () => {
  assert.equal(decodeNewChatHash("#chat/abc"), null);
  assert.equal(decodeNewChatHash("#newsletter"), null);
  assert.equal(decodeNewChatHash("#new?workspace=../etc"), null);
  assert.equal(decodeNewChatHash(`#new?prompt=${"a".repeat(NEW_CHAT_PROMPT_MAX + 50)}`)?.prompt.length, NEW_CHAT_PROMPT_MAX);
  // The plain nav decoder still treats it as the chat view (no thread), so nothing else routes on it.
  assert.deepEqual(decodeNavHash("#new?workspace=x"), { view: "chat" });
});

test("the sign-in stash: fresh links only, other deep links win, a non-link login visit clears it", () => {
  const store = new Map<string, string>();
  const g = globalThis as unknown as { window?: unknown; localStorage?: unknown };
  const loc = { hash: "" };
  g.window = { location: loc };
  g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) };
  try {
    stashNewChatHash("#new?workspace=w1&prompt=hi", 1_000);
    assert.equal(pendingNewChatHash(2_000), "#new?workspace=w1&prompt=hi");
    assert.equal(pendingNewChatHash(1_000 + 16 * 60 * 1000), "", "expires");
    loc.hash = "#chat/abc";
    assert.equal(pendingNewChatHash(2_000), "", "another deep link wins");
    loc.hash = "";
    stashNewChatHash("", 3_000);
    assert.equal(pendingNewChatHash(4_000), "", "a login visit without a link clears it");
    stashNewChatHash("#new?prompt=x", 5_000);
    clearNewChatStash();
    assert.equal(pendingNewChatHash(6_000), "");
  } finally { delete g.window; delete g.localStorage; }
});
