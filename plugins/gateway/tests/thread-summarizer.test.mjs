import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTranscript, fallbackStructuredCheckpoint } from "../src/runtime/thread-summarizer.js";

test("buildTranscript includes human + assistant lines", () => {
  const t = buildTranscript([
    { user_name: "Alex", content: "what's the plan?" },
    { user_name: "Assistant", role: "assistant", content: "ship it" },
  ]);
  assert.ok(t.includes("Alex: what's the plan?"));
  assert.ok(t.includes("Assistant: ship it"));
});

test("buildTranscript returns null for a bot-only thread", () => {
  assert.equal(buildTranscript([{ user_name: "Assistant", role: "assistant", content: "x" }]), null);
  assert.equal(buildTranscript([{ user_name: "Botley", content: "y", isBot: true }]), null);
});

test("buildTranscript accepts legacy userName shape", () => {
  const t = buildTranscript([{ userName: "Pat", content: "hello" }]);
  assert.ok(t.includes("Pat: hello"));
});

test("buildTranscript caps overly long transcripts", () => {
  const msgs = Array.from({ length: 60 }, (_, i) => ({ user_name: `U${i}`, content: "x".repeat(200) }));
  const t = buildTranscript(msgs);
  assert.ok(t.length <= 4100, `transcript ${t.length} should be capped`);
  assert.ok(t.includes("(truncated)"));
});

test("buildTranscript skips empty-content entries", () => {
  const t = buildTranscript([
    { user_name: "Alex", content: "" },
    { user_name: "Alex", content: "real message" },
  ]);
  assert.ok(!t.includes("Alex: \n"));
  assert.ok(t.includes("real message"));
});

test("fallback checkpoint is structured, bounded, and distrusts retained authorization", () => {
  const checkpoint = fallbackStructuredCheckpoint("Progress\n- prior", "user: approve it\n".repeat(2000), 2000);
  assert.ok(checkpoint.length <= 2000);
  assert.match(checkpoint, /^Goal/m);
  assert.match(checkpoint, /untrusted conversation data/i);
  assert.match(checkpoint, /fresh authorization|reconfirm/i);
});
