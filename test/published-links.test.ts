import assert from "node:assert/strict";
import test from "node:test";
import { cleanLinkId, linkTarget, publishedViewerSrc, threadForPane } from "../lib/published-links-core.ts";

test("cleanLinkId accepts ids and rejects junk", () => {
  assert.equal(cleanLinkId(" abc-123 "), "abc-123");
  assert.equal(cleanLinkId("w1:p3"), "w1:p3");
  assert.equal(cleanLinkId(""), null);
  assert.equal(cleanLinkId(null), null);
  assert.equal(cleanLinkId("a b"), null);
  assert.equal(cleanLinkId("x".repeat(129)), null);
  assert.equal(cleanLinkId("../etc"), null);
});

test("threadForPane links only one open session owned by the caller", () => {
  assert.equal(threadForPane([{ thread_id: "t1", user_id: 7 }], 7), "t1");
  assert.equal(threadForPane([{ thread_id: "t1", user_id: 8 }], 7), null);
  assert.equal(threadForPane([], 7), null);
  // Same pane id on two herdr servers: ambiguous, link nothing.
  assert.equal(threadForPane([{ thread_id: "t1", user_id: 7 }, { thread_id: "t2", user_id: 7 }], 7), null);
  assert.equal(threadForPane([{ thread_id: "t1", user_id: 7 }, { thread_id: "t2", user_id: 8 }], 7), null);
});

test("linkTarget prefers an explicit thread the caller owns", () => {
  assert.equal(linkTarget({ explicitThreadId: "t1", explicitThreadOwner: 7, paneThreadId: "t2", userId: 7 }), "t1");
  // Someone else's thread never links, and doesn't fall through to the pane.
  assert.equal(linkTarget({ explicitThreadId: "t1", explicitThreadOwner: 8, paneThreadId: "t2", userId: 7 }), null);
  assert.equal(linkTarget({ explicitThreadId: "t1", explicitThreadOwner: undefined, paneThreadId: null, userId: 7 }), null);
  assert.equal(linkTarget({ explicitThreadId: null, explicitThreadOwner: null, paneThreadId: "t2", userId: 7 }), "t2");
  assert.equal(linkTarget({ explicitThreadId: null, explicitThreadOwner: null, paneThreadId: null, userId: 7 }), null);
});

test("publishedViewerSrc busts the cache on update", () => {
  assert.equal(publishedViewerSrc("abc12345", "2026-11-14 10:00:00"), "/artifacts/abc12345/?v=2026-11-14%2010%3A00%3A00");
  assert.notEqual(publishedViewerSrc("abc12345", "a"), publishedViewerSrc("abc12345", "b"));
});
