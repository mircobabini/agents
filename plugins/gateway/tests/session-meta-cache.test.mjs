import assert from "node:assert/strict";
import test from "node:test";

import { sanitizeMetaSnapshot, SessionMetaAdapter } from "../src/session-bridge/meta.mjs";

test("meta returns disabled states without resolving or calling a model", async () => {
  let calls = 0;
  const dependencies = {
    generate: async () => { calls += 1; },
    resolveLanguageModel: () => { calls += 1; },
  };
  const disabled = new SessionMetaAdapter({ config: { enabled: false }, ...dependencies });
  assert.deepEqual(await disabled.chat({ bindingKey: "a", text: "status?" }), {
    enabled: false,
    reason: "disabled",
  });
  const unconfigured = new SessionMetaAdapter({ config: {}, ...dependencies });
  assert.deepEqual(await unconfigured.chat({ bindingKey: "a", text: "status?" }), {
    enabled: false,
    reason: "model_not_configured",
  });
  assert.equal(calls, 0);
});

test("meta uses an explicit configured model with no tools and only a public snapshot", async () => {
  let request;
  const adapter = new SessionMetaAdapter({
    config: { model: "configured-model" },
    resolveLanguageModel: (id) => ({ resolved: id }),
    generate: async (args) => {
      request = args;
      return { text: "Session is working." };
    },
  });
  const result = await adapter.chat({
    bindingKey: "platform:thread-a",
    text: "What is happening?",
    snapshot: {
      session: { name: "Synthetic", agent: "pi", state: "working", id: "private-id" },
      idle: false,
      pending: true,
      cwd: "/private/path",
      files: [{ name: "note.txt", mediaType: "text/plain", path: "/private/note.txt" }],
      publicEvents: [
        { type: "output", phase: "commentary", text: "Reading the note", thought: "private thought" },
        { type: "tool_result", text: "private tool output" },
      ],
      rawTools: [{ secret: true }],
    },
  });
  assert.equal(result.modelId, "configured-model");
  assert.deepEqual(request.model, { resolved: "configured-model" });
  assert.equal(Object.hasOwn(request, "tools"), false);
  assert.match(request.system, /Reading the note/);
  assert.doesNotMatch(request.system, /private-id|private\/path|private thought|private tool output|secret/);
  assert.deepEqual(request.messages, [{ role: "user", content: "What is happening?" }]);
});

test("meta policy resolution and history remain isolated and bounded per binding", async () => {
  const requests = [];
  let policyCalls = 0;
  const adapter = new SessionMetaAdapter({
    config: { modelPolicy: { strategy: "fixed", model: "policy-model" } },
    maxHistoryMessages: 4,
    resolvePolicy: async ({ policy }) => {
      policyCalls += 1;
      assert.equal(policy.model, "policy-model");
      return { modelId: "policy-model", tier: null };
    },
    resolveLanguageModel: (id) => id,
    generate: async (args) => {
      requests.push(args);
      return { text: `answer-${requests.length}` };
    },
  });
  await adapter.chat({ bindingKey: "a", text: "a-one" });
  await adapter.chat({ bindingKey: "a", text: "a-two" });
  await adapter.chat({ bindingKey: "a", text: "a-three" });
  await adapter.chat({ bindingKey: "b", text: "b-one" });

  assert.equal(policyCalls, 4);
  assert.deepEqual(requests[2].messages, [
    { role: "user", content: "a-one" },
    { role: "assistant", content: "answer-1" },
    { role: "user", content: "a-two" },
    { role: "assistant", content: "answer-2" },
    { role: "user", content: "a-three" },
  ].slice(-4));
  assert.deepEqual(requests[3].messages, [{ role: "user", content: "b-one" }]);
  assert.equal(Object.hasOwn(requests[3], "tools"), false);
});

test("meta accepts the gateway snake-case policy config shape", async () => {
  let resolvedPolicy;
  const adapter = new SessionMetaAdapter({
    config: { model_policy: { strategy: "fixed", model: "snake-model" } },
    resolvePolicy: async ({ policy }) => {
      resolvedPolicy = policy;
      return { modelId: policy.model };
    },
    resolveLanguageModel: (id) => id,
    generate: async () => ({ text: "ok" }),
  });
  const result = await adapter.chat({ bindingKey: "snake", text: "status" });
  assert.deepEqual(resolvedPolicy, { strategy: "fixed", model: "snake-model" });
  assert.equal(result.modelId, "snake-model");
});

test("snapshot sanitizer excludes unknown fields, paths, tool payloads, and thoughts", () => {
  const clean = sanitizeMetaSnapshot({
    session: { name: "Example", agent: "claude", state: "idle", file: "/secret/transcript" },
    files: [{ name: "report.md", mediaType: "text/markdown", path: "/secret/report.md" }],
    publicEvents: [
      { type: "input", text: "hello", images: [{ data: "secret-bytes" }] },
      { type: "state", state: "idle", terminalInput: "draft password" },
      { type: "tool_result", text: "secret result" },
    ],
    thought: "secret thought",
  });
  assert.deepEqual(clean, {
    session: { name: "Example", agent: "claude", state: "idle" },
    files: [{ name: "report.md", mediaType: "text/markdown" }],
    publicEvents: [
      { type: "input", text: "hello" },
      { type: "state", state: "idle" },
    ],
  });
});

test("snapshot sanitizer enforces its serialized size cap", () => {
  const clean = sanitizeMetaSnapshot({
    publicEvents: Array.from({ length: 20 }, (_, index) => ({
      type: "output",
      text: `${index}:${"x".repeat(1000)}`,
    })),
  }, { maxChars: 200 });
  assert.ok(JSON.stringify(clean).length <= 200);
  assert.equal(clean.truncated, true);
});
