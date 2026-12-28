import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeDiscordText, resolveDiscordMentions, normalizeDiscordMessageText, fetchThreadHistory } from "../src/platforms/discord/helpers.js";

const BOT = "100";

test("bot mentions are removed with leading punctuation in both forms", () => {
  for (const mention of [`<@${BOT}>`, `<@!${BOT}>`]) {
    for (const punctuation of ["", ":", ","]) {
      assert.equal(normalizeDiscordText(`${mention}${punctuation} status?`, { botUserId: BOT }), "status?");
    }
  }
});

test("bot removal preserves sentence punctuation and closes only its gap", () => {
  for (const [text, expected] of [
    [`hey <@${BOT}> there`, "hey there"],
    [`thanks <@${BOT}>, that worked`, "thanks, that worked"],
    [`all done <@${BOT}>`, "all done"],
    [`one\n<@${BOT}> two`, "one\ntwo"],
  ]) assert.equal(normalizeDiscordText(text, { botUserId: BOT }), expected);
});

test("third-party mentions prefer guild display names over global names", () => {
  const message = {
    content: `<@${BOT}> <@123> was promoted, what level do they have now?`,
    mentions: {
      users: new Map([["123", { username: "alex", globalName: "Alex Global" }]]),
      members: new Map([["123", { displayName: "Alex Parker" }]]),
    },
  };
  assert.equal(normalizeDiscordMessageText(message, { botUserId: BOT }), "@Alex Parker (123) was promoted, what level do they have now?");
});

test("nickname mentions accept Map and object name lookups", () => {
  for (const users of [new Map([["123", "Alex"]]), { "123": "Alex" }]) {
    assert.equal(normalizeDiscordText("ask <@!123>", { users }), "ask @Alex (123)");
  }
});

test("roles and channels render names or identifiable fallbacks", () => {
  assert.equal(normalizeDiscordText("<@&456> in <#789>", { roles: { "456": "Developers" }, channels: new Map([["789", "general"]]) }), "@Developers in #general");
  assert.equal(normalizeDiscordText("<@&456> in <#789>"), "@role:456 in #789");
});

test("only explicitly mapped bot roles are removed with a bot id", () => {
  const botRoleIds = new Set(["456"]);
  assert.equal(normalizeDiscordText("<@&456>: ask <@&789>", { botUserId: BOT, botRoleIds }), "ask @role:789");
  assert.equal(normalizeDiscordText("<@&456>", { botRoleIds }), "@role:456");
});

test("custom and animated emoji are readable while timestamps stay intact", () => {
  assert.equal(normalizeDiscordText("<:wave:123> <a:dance:456> <t:1700000000:F>"), ":wave: :dance: <t:1700000000:F>");
});

test("unknown user ids stay resolvable", () => {
  assert.equal(normalizeDiscordText(`<@${BOT}> check <@123> and <@!456>`, { botUserId: BOT }), "check @123 and @456");
  assert.equal(normalizeDiscordText("<@123>", { users: { "123": "123" } }), "@123");
});

test("without a bot id every mention is preserved", () => {
  assert.equal(normalizeDiscordText(`<@${BOT}> <@!123> <@&456> <#789>`), `@${BOT} @123 @role:456 #789`);
  assert.equal(normalizeDiscordMessageText({ content: `<@${BOT}>`, mentions: { users: { [BOT]: { username: "Assistant" } } } }), `@Assistant (${BOT})`);
});

test("newlines and indentation away from mention removal survive", () => {
  const code = "run this:\n```\n  indented  code\n```\n  line two\n";
  assert.equal(normalizeDiscordText(`<@${BOT}> ${code}`, { botUserId: BOT }), code.trim());
  const text = "line one\n\n    line  two\t\tend";
  assert.equal(normalizeDiscordText(`  ${text}\n`), text);
  assert.equal(normalizeDiscordText(`one  <@${BOT}>  two\n    three  four`, { botUserId: BOT }), "one two\n    three  four");
  assert.equal(normalizeDiscordText(`one\n<@${BOT}>\n    two`, { botUserId: BOT }), "one\n\n    two");
});

test("mention resolution accepts plain objects and skips the addressed bot", () => {
  assert.deepEqual(resolveDiscordMentions({ mentions: {
    users: { "123": { globalName: "Alex", username: "alex" }, "124": { username: "sam" }, [BOT]: { username: "Assistant" } },
    members: { "123": { displayName: "Alex Local" } },
    roles: { "456": { name: "Developers" } },
    channels: { "789": { name: "general" } },
  } }, { botUserId: BOT }), {
    users: new Map([["123", "Alex Local"], ["124", "sam"]]),
    roles: new Map([["456", "Developers"]]),
    channels: new Map([["789", "general"]]),
    botRoleIds: new Set(),
  });
});

test("mention resolution accepts values-only and get-only collections", () => {
  assert.equal(normalizeDiscordMessageText({
    content: "<@123> <@!124> <@&456> <#789>",
    mentions: {
      users: { values: () => [{ id: "123", username: "Alex" }, { id: "124", username: "Sam" }].values() },
      members: { values: () => [{ user: { id: "123" }, displayName: "Alex Local" }].values() },
      roles: { get: (id) => id === "456" ? { name: "Developers" } : undefined },
      channels: { get: (id) => id === "789" ? { name: "general" } : undefined },
    },
  }), "@Alex Local (123) @Sam (124) @Developers #general");
});

test("missing mention collections and members are safe", () => {
  for (const message of [undefined, null, {}, { mentions: {} }, { mentions: { users: { "123": null }, members: { "123": undefined } } }]) {
    assert.deepEqual(resolveDiscordMentions(message), { users: new Map(), roles: new Map(), channels: new Map(), botRoleIds: new Set() });
    assert.equal(normalizeDiscordMessageText(message), "");
  }
});

test("message normalization resolves mentions in embeds", () => {
  assert.equal(normalizeDiscordMessageText({
    embeds: [{ title: "Update", description: "ask <@123>", fields: [{ name: "Channel", value: "<#789>" }] }],
    mentions: { users: { "123": { username: "Alex" } }, channels: { "789": { name: "general" } } },
  }), "Update\nask @Alex (123)\nChannel: #general");
});

test("thread history resolves mentions and retains chronological output shape", async () => {
  const channel = { messages: { fetch: async (options) => {
    assert.deepEqual(options, { limit: 31 });
    return new Map([
      ["11", { id: "11", author: { id: BOT }, content: "ask <@123>", mentions: { users: { "123": { username: "Alex" } } } }],
      ["10", { id: "10", author: { id: "124", username: "Sam" }, content: `<@${BOT}> ask <@!123> and <@&456> in <#789>`, mentions: { members: new Map([["123", { displayName: "Alex Local" }]]), roles: new Map([["456", { name: "Developers" }]]), channels: new Map([["789", { name: "general" }]]) } }],
    ]);
  } } };
  assert.deepEqual(await fetchThreadHistory(channel, BOT), [
    { role: "user", content: "ask @Alex Local (123) and @Developers in #general", user_id: "124", user_name: "Sam", ts: "10", imageFiles: [], audioFiles: [] },
    { role: "assistant", content: "ask @Alex (123)", user_id: BOT, user_name: "Assistant", ts: "11", imageFiles: [], audioFiles: [] },
  ]);
});

test("message normalization strips managed bot roles and names other roles", () => {
  const message = {
    content: "<@&456>: ask <@&789>",
    mentions: { roles: new Map([
      ["456", { name: "Assistant", tags: { botId: BOT } }],
      ["789", { name: "Developers", tags: { botId: "200" } }],
    ]) },
  };
  assert.deepEqual(resolveDiscordMentions(message, { botUserId: BOT }).botRoleIds, new Set(["456"]));
  assert.equal(normalizeDiscordMessageText(message, { botUserId: BOT }), "ask @Developers");
});

test("normalizeDiscordText preserves @botName in multi-mention messages while dropping lone openers", () => {
  const users = { "123": "PeerBot" };
  assert.equal(normalizeDiscordText(`<@${BOT}> status?`, { botUserId: BOT, botName: "Botley", users }), "status?");
  assert.equal(normalizeDiscordText(`<@${BOT}> <@123> thoughts?`, { botUserId: BOT, botName: "Botley", users }), "@Botley @PeerBot (123) thoughts?");
  assert.equal(normalizeDiscordText(`<@123> what about <@${BOT}>?`, { botUserId: BOT, botName: "Botley", users }), "@PeerBot (123) what about @Botley?");
});
