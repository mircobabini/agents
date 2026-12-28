import { test } from "node:test";
import assert from "node:assert/strict";
import { deliverDiscordReply } from "../src/platforms/discord/reply-planner.js";

const MENTIONS = { parse: [], repliedUser: false };

function fixture({ failSends = 0, failEdit = false, failDelete = false } = {}) {
  const calls = [];
  let sends = 0;
  return {
    calls,
    channel: {
      async send(payload) {
        calls.push(["send", payload]);
        if (++sends <= failSends) throw new Error("send failed");
        return { id: `sent-${sends}` };
      },
    },
    placeholder: {
      id: "placeholder",
      async edit(content) {
        calls.push(["edit", content]);
        if (failEdit) throw new Error("edit failed");
        return { id: "placeholder" };
      },
      async delete() {
        calls.push(["delete"]);
        if (failDelete) throw new Error("delete failed");
      },
    },
    logger: {
      warn(message) { calls.push(["warn", message]); },
      log(message) { calls.push(["log", message]); },
      error(message) { calls.push(["error", message]); },
    },
  };
}

test("repost sends before deleting, suppresses mentions and returns firstReplyId", async () => {
  const f = fixture();
  const result = await deliverDiscordReply({ ...f, finalDelivery: "repost", messages: ["first", "second"] });
  assert.deepEqual(f.calls, [
    ["send", { content: "first", allowedMentions: MENTIONS }],
    ["delete"],
    ["send", { content: "second", allowedMentions: MENTIONS }],
  ]);
  assert.equal(result.firstReplyId, "sent-1");
});

test("failed repost falls back to edit and never deletes the placeholder", async () => {
  const f = fixture({ failSends: 1 });
  const result = await deliverDiscordReply({ ...f, finalDelivery: "repost", messages: ["first"] });
  assert.deepEqual(f.calls, [
    ["send", { content: "first", allowedMentions: MENTIONS }],
    ["warn", "[agents-gateway] Discord reply repost failed: send failed"],
    ["edit", { content: "first", allowedMentions: MENTIONS }],
  ]);
  assert.equal(result.firstReplyId, "placeholder");
});

test("failed repost and edit fall back to a suppressed send", async () => {
  const f = fixture({ failSends: 1, failEdit: true });
  const result = await deliverDiscordReply({ ...f, finalDelivery: "repost", messages: ["first", "second"] });
  assert.deepEqual(f.calls, [
    ["send", { content: "first", allowedMentions: MENTIONS }],
    ["warn", "[agents-gateway] Discord reply repost failed: send failed"],
    ["edit", { content: "first", allowedMentions: MENTIONS }],
    ["warn", "[agents-gateway] Discord reply edit failed: edit failed"],
    ["send", { content: "first", allowedMentions: MENTIONS }],
    ["delete"],
    ["send", { content: "second", allowedMentions: MENTIONS }],
  ]);
  assert.equal(result.firstReplyId, "sent-2");
});

test("edit mode edits the first message and suppresses follow-up mentions", async () => {
  const f = fixture();
  const result = await deliverDiscordReply({ ...f, finalDelivery: "edit", messages: ["first", "second"] });
  assert.deepEqual(f.calls, [["edit", { content: "first", allowedMentions: MENTIONS }], ["send", { content: "second", allowedMentions: MENTIONS }]]);
  assert.equal(result.firstReplyId, "placeholder");
});

test("failed edit falls back to a suppressed send", async () => {
  const f = fixture({ failEdit: true });
  const result = await deliverDiscordReply({ ...f, finalDelivery: "edit", messages: ["first"] });
  assert.deepEqual(f.calls, [
    ["edit", { content: "first", allowedMentions: MENTIONS }],
    ["warn", "[agents-gateway] Discord reply edit failed: edit failed"],
    ["send", { content: "first", allowedMentions: MENTIONS }],
    ["delete"],
  ]);
  assert.equal(result.firstReplyId, "sent-1");
});

test("without a placeholder both modes suppress mentions", async () => {
  for (const finalDelivery of ["edit", "repost"]) {
    const f = fixture();
    const result = await deliverDiscordReply({ ...f, placeholder: null, finalDelivery, messages: ["first", "second"] });
    assert.deepEqual(f.calls, [["send", { content: "first", allowedMentions: MENTIONS }], ["send", { content: "second", allowedMentions: MENTIONS }]]);
    assert.equal(result.firstReplyId, "sent-1");
  }
});

test("delete failure logs the existing message and still delivers follow-ups", async () => {
  const f = fixture({ failDelete: true });
  const result = await deliverDiscordReply({ ...f, finalDelivery: "repost", messages: ["first", "second"], placeholderDeleteLogPrefix: "[discord-thread-watcher]" });
  assert.equal(result.firstReplyId, "sent-1");
  assert.deepEqual(f.calls[2], ["log", "[discord-thread-watcher] placeholder delete failed: delete failed"]);
  assert.equal(f.calls[3][0], "send");
});

test("exhausted fallbacks log failure and preserve the placeholder", async () => {
  const f = fixture({ failSends: 2, failEdit: true });
  const result = await deliverDiscordReply({ ...f, finalDelivery: "repost", messages: ["first"] });
  assert.equal(result.firstReplyId, null);
  assert.ok(!f.calls.some(([method]) => method === "delete"));
  assert.deepEqual(f.calls.at(-1), ["error", "[agents-gateway] failed to post Discord reply: send failed"]);
});

test("no messages returns a null firstReplyId", async () => {
  const f = fixture();
  assert.deepEqual(await deliverDiscordReply({ ...f, finalDelivery: "repost", messages: [] }), { firstReplyId: null, incomplete: false, deliveredCount: 0 });
  assert.deepEqual(f.calls, []);
});

test("exhausted first-message fallbacks stop delivery before follow-ups", async () => {
  for (const placeholderPresent of [true, false]) {
    const f = fixture({ failSends: 2, failEdit: true });
    const result = await deliverDiscordReply({ ...f, placeholder: placeholderPresent ? f.placeholder : null, finalDelivery: "repost", messages: ["first", "second", "third"] });
    assert.deepEqual(result, { firstReplyId: null, incomplete: true, deliveredCount: 0 });
    assert.ok(f.calls.filter(([method]) => method === "send").every(([, payload]) => payload.content === "first"));
    assert.equal(f.calls.filter(([method]) => method === "send").length, placeholderPresent ? 2 : 1);
  }
});


test("without progress only message zero may notify the requester", async () => {
  for (const finalDelivery of ["edit", "repost"]) {
    const f = fixture();
    await deliverDiscordReply({ ...f, placeholder: null, finalDelivery, notifyUserId: "123", messages: ["Ask @everyone <@456>", "second"] });
    assert.deepEqual(f.calls, [
      ["send", { content: "<@123> Ask @everyone <@456>", allowedMentions: { parse: [], users: ["123"], repliedUser: false } }],
      ["send", { content: "second", allowedMentions: MENTIONS }],
    ]);
  }
});

test("requester mentions keep 2000-character deliveries within the limit", async () => {
  for (const body of [`${"a".repeat(1000)}\n${"b".repeat(999)}`, "a".repeat(2000)]) {
    const f = fixture();
    await deliverDiscordReply({ ...f, placeholder: null, notifyUserId: "123", messages: [body, "second"] });
    const first = f.calls[0][1];
    assert.ok(first.content.length <= 2000);
    assert.equal(first.content, `<@123> ${body.includes("\n") ? "a".repeat(1000) : "a".repeat(1993)}`);
    assert.deepEqual(first.allowedMentions, { parse: [], users: ["123"], repliedUser: false });
    assert.equal(f.calls[1][1].content, "second");
  }
});

test("progress keeps requester notifications suppressed through fallbacks", async () => {
  for (const options of [{}, { failSends: 1, failEdit: true }]) {
    const f = fixture(options);
    await deliverDiscordReply({ ...f, finalDelivery: "repost", notifyUserId: "123", messages: ["<@123>", "second"] });
    const deliveries = f.calls.filter(([method]) => method === "send" || method === "edit");
    for (const [, payload] of deliveries) assert.deepEqual(payload.allowedMentions, MENTIONS);
  }
});


test("a failed second message reports an incomplete reply and continues to the third", async () => {
  const f = fixture();
  let attempts = 0;
  f.channel.send = async (payload) => {
    f.calls.push(["send", payload]);
    if (++attempts === 2) throw new Error("second message rejected");
    return { id: `sent-${attempts}` };
  };
  const result = await deliverDiscordReply({ ...f, finalDelivery: "repost", messages: ["first", "second", "third"] });
  assert.deepEqual(result, { firstReplyId: "sent-1", incomplete: true, deliveredCount: 2 });
  assert.equal(attempts, 3);
  assert.ok(f.calls.some(([method, line]) => method === "error" && line.includes("second message rejected")));
});

test("a complete reply counts edits and sends as deliveries", async () => {
  const f = fixture();
  const result = await deliverDiscordReply({ ...f, finalDelivery: "edit", messages: ["first", "second"] });
  assert.deepEqual(result, { firstReplyId: "placeholder", incomplete: false, deliveredCount: 2 });
});


test("fresh-send fallback warns on delete failure and continues delivery", async () => {
  const f = fixture({ failEdit: true, failDelete: true });
  const result = await deliverDiscordReply({ ...f, finalDelivery: "edit", messages: ["first", "second"] });
  assert.deepEqual(result, { firstReplyId: "sent-1", incomplete: false, deliveredCount: 2 });
  assert.deepEqual(f.calls.slice(-3), [
    ["delete"],
    ["warn", "[agents-gateway] discord placeholder delete failed: delete failed"],
    ["send", { content: "second", allowedMentions: MENTIONS }],
  ]);
});
