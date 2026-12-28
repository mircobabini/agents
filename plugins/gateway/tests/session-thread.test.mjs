import test from "node:test";
import assert from "node:assert/strict";
import { canonicalSessionThread } from "../src/session-bridge/session-thread.mjs";

class ThreadError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

test("canonicalSessionThread keeps only the canonical Slack DM or Android thread fields", () => {
  const slack = { workspaceId: "T012ABC", channelId: "D012ABC", threadTs: "1700000000.000100", extra: true };
  assert.deepEqual(canonicalSessionThread(slack, ThreadError, "BAD", "bad"),
    { workspaceId: "T012ABC", channelId: "D012ABC", threadTs: "1700000000.000100" });
  const android = { workspaceId: "android", channelId: "android", threadTs: "t_abcdef12" };
  assert.deepEqual(canonicalSessionThread(android, ThreadError, "BAD", "bad"), android);
});

test("canonicalSessionThread throws the caller's error class and code for anything else", () => {
  for (const thread of [null, undefined, {},
    { workspaceId: "T012ABC", channelId: "C012ABC", threadTs: "1700000000.000100" },
    { workspaceId: "T012ABC", channelId: "D012ABC", threadTs: "not-a-ts" },
    { workspaceId: "android", channelId: "android", threadTs: "1700000000.000100" }]) {
    assert.throws(() => canonicalSessionThread(thread, ThreadError, "INVALID_DESTINATION", "nope"),
      (error) => error instanceof ThreadError && error.code === "INVALID_DESTINATION" && error.message === "nope");
  }
});
