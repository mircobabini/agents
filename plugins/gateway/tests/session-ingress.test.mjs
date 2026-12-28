import test from "node:test";
import assert from "node:assert/strict";
import {
  buildConversationKey,
  buildSlackDmConversation,
  classifySessionIngress,
  normalizeTrustedSlackUserIds,
  parseSessionControl,
  SessionIngressPolicyError,
} from "../src/session-bridge/ingress-policy.mjs";

const ADMIN = "UADMIN123";
const dm = {
  workspaceId: "TACME123",
  channelId: "DACME456",
  userId: ADMIN,
  ts: "1770000000.000100",
  isDm: true,
  text: "hello",
  attachments: [],
};

function conversation(event = dm) {
  return buildSlackDmConversation(event);
}

function bindingFor(event = dm) {
  return {
    conversation: conversation(event),
    target: { harness: "example", serverId: "srv-1", nativeSessionId: "native-1" },
  };
}

function classify(overrides = {}) {
  return classifySessionIngress({
    enabled: true,
    trustedSlackUserIds: [ADMIN],
    canonicalAdmin: true,
    event: dm,
    ...overrides,
  });
}

test("feature disabled leaves every message unchanged before validation", () => {
  assert.deepEqual(classifySessionIngress({
    enabled: false,
    trustedSlackUserIds: ["display-name-not-an-id"],
    canonicalAdmin: false,
    event: { text: "!session list" },
    binding: { malformed: true },
  }), { disposition: "normal" });
});

test("unrelated unbound chats remain on the normal path", () => {
  assert.deepEqual(classify({ event: { ...dm, text: "ordinary question" } }), {
    disposition: "normal",
  });
  assert.deepEqual(classify({
    event: { ...dm, channelId: "CPUBLIC1", isDm: false, text: "ordinary channel message" },
  }), { disposition: "normal" });
  for (const text of ["stop", "stop!", "queue later", "queue", "btw hello", "btw"]) {
    assert.deepEqual(classify({ event: { ...dm, text } }), { disposition: "normal" });
    assert.deepEqual(classify({
      event: { ...dm, channelId: "CPUBLIC1", isDm: false, text },
    }), { disposition: "normal" });
  }
});

test("trusted identities are canonical Slack user IDs, never names or email", () => {
  assert.deepEqual([...normalizeTrustedSlackUserIds([ADMIN, ADMIN])], [ADMIN]);
  for (const value of ["admin", "admin@example.com", "", null]) {
    assert.throws(
      () => normalizeTrustedSlackUserIds([value]),
      (error) => error instanceof SessionIngressPolicyError && error.code === "INVALID_TRUSTED_USER_ID",
    );
  }
});

test("authorization requires both allowlist membership and canonical admin proof", () => {
  const bound = bindingFor();
  assert.equal(classify({ canonicalAdmin: false, binding: bound }).code, "UNAUTHORIZED");
  assert.equal(classify({ trustedSlackUserIds: ["UOTHER123"], binding: bound }).code, "UNAUTHORIZED");
  assert.equal(classify({ canonicalAdmin: "true", binding: bound }).code, "UNAUTHORIZED");
});

test("unbound session commands from non-admins stay on the normal chat path", () => {
  assert.deepEqual(classify({ canonicalAdmin: false, event: { ...dm, userId: "UOTHER123", text: "!session list" } }), { disposition: "normal" });
  assert.deepEqual(classify({ canonicalAdmin: false, event: { ...dm, channelId: "CPUBLIC1", isDm: false, text: "session status" } }), { disposition: "normal" });
  // Admins outside a DM still get told where the feature lives.
  assert.equal(classify({ event: { ...dm, channelId: "CPUBLIC1", isDm: false, text: "!session list" } }).disposition, "reject");
});

test("unauthorized bound threads fail closed instead of reaching normal runtime", () => {
  const result = classify({
    canonicalAdmin: false,
    event: { ...dm, userId: "UOTHER123", text: "looks ordinary" },
    binding: bindingFor(),
  });
  assert.equal(result.disposition, "reject");
  assert.equal(result.code, "UNAUTHORIZED");
});

test("DM scope and canonical Slack identifiers are required for intercepted traffic", () => {
  assert.equal(classify({
    event: { ...dm, channelId: "CPUBLIC1", isDm: false, text: "!session list" },
  }).code, "INVALID_SLACK_EVENT");
  for (const patch of [
    { workspaceId: "workspace" },
    { channelId: "D bad" },
    { userId: "Some Name" },
    { ts: "not-a-ts" },
    { threadTs: "also-not-a-ts" },
  ]) {
    const result = classify({ event: { ...dm, ...patch, text: "!session list" } });
    assert.equal(result.disposition, "reject");
    assert.equal(result.code, "INVALID_SLACK_EVENT");
  }
});

test("top-level DMs use thread_ts when present and otherwise their own ts", () => {
  const top = conversation();
  assert.equal(top.threadId, dm.ts);
  assert.equal(
    conversation({ ...dm, ts: "1770000001.000200", threadTs: dm.ts }).threadId,
    dm.ts,
  );
  assert.equal(
    buildConversationKey(top),
    "slack:TACME123:DACME456:1770000000.000100",
  );
});

test("conversation identity is structured and scope is checked separately", () => {
  const result = classify({ binding: bindingFor() });
  assert.equal(result.disposition, "session");
  assert.equal(result.conversation.scope, "dm_thread");
  assert.equal(result.binding.target.harness, "example");

  const wrongScope = bindingFor();
  wrongScope.conversation = { ...wrongScope.conversation, scope: "public_thread" };
  assert.equal(classify({ binding: wrongScope }).code, "BINDING_MISMATCH");
});

test("session commands parse without lowercasing opaque handles", () => {
  assert.deepEqual(parseSessionControl(" !SESSION LIST "), { kind: "session", operation: "list" });
  assert.deepEqual(parseSessionControl("!session load Case.Sensitive:7"), {
    kind: "session",
    operation: "load",
    handle: "Case.Sensitive:7",
  });
  assert.deepEqual(parseSessionControl("!session detach"), { kind: "session", operation: "detach" });
  assert.deepEqual(parseSessionControl("!session status"), { kind: "session", operation: "status" });
  assert.equal(parseSessionControl("!session load ../../escape").code, "INVALID_SESSION_HANDLE");
  assert.equal(parseSessionControl("!session nope").code, "INVALID_SESSION_COMMAND");
});

test("session management commands are intercepted even before a binding exists", () => {
  for (const text of ["!session list", "!session load handle-1", "!session detach", "!session status"]) {
    const result = classify({ event: { ...dm, text } });
    assert.equal(result.disposition, "session");
    assert.equal(result.action.kind, "session");
  }
});

test("stop controls are standalone and case-insensitive", () => {
  const bound = bindingFor();
  for (const text of ["stop", "STOP", "Stop!"]) {
    assert.deepEqual(classify({ event: { ...dm, text }, binding: bound }).action, { kind: "stop" });
  }
  assert.equal(parseSessionControl("stop please"), null);
});

test("queue and btw require text in a bound thread", () => {
  const bound = bindingFor();
  assert.deepEqual(classify({ event: { ...dm, text: "QUEUE do this next" }, binding: bound }).action, {
    kind: "queue",
    text: "do this next",
  });
  assert.deepEqual(classify({ event: { ...dm, text: "btw quick question" }, binding: bound }).action, {
    kind: "btw",
    text: "quick question",
  });
  assert.equal(classify({ event: { ...dm, text: "queue" }, binding: bound }).code, "CONTROL_TEXT_REQUIRED");
  assert.deepEqual(classify({ event: { ...dm, text: "btw something" } }), { disposition: "normal" });
});

test("ordinary and attachment-only bound messages route to the native session", () => {
  const bound = bindingFor();
  const ordinary = classify({ binding: bound });
  assert.equal(ordinary.disposition, "session");
  assert.deepEqual(ordinary.action, {
    kind: "message",
    text: "hello",
    attachmentCount: 0,
    attachmentOnly: false,
  });

  const attachmentOnly = classify({
    event: { ...dm, text: "", attachments: [{ providerFileId: "FEXAMPLE1" }] },
    binding: bound,
  });
  assert.equal(attachmentOnly.disposition, "session");
  assert.equal(attachmentOnly.action.attachmentOnly, true);
  assert.equal(attachmentOnly.action.attachmentCount, 1);
});

test("empty bound events and mismatched bindings fail closed", () => {
  assert.equal(classify({
    event: { ...dm, text: "", attachments: [] },
    binding: bindingFor(),
  }).code, "EMPTY_MESSAGE");

  const otherThread = bindingFor({ ...dm, ts: "1770000009.000900" });
  assert.equal(classify({ binding: otherThread }).code, "BINDING_MISMATCH");
  assert.equal(classify({ binding: { malformed: true } }).code, "INVALID_BINDING");
});
