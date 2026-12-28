import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackWorkspaceClient } from "../src/platforms/slack/workspace-client.js";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const BOT = "U0BOT0001";
const PEER = "U0PEER001";
const ALEX = "U0ALEX001";
const quiet = { log() {}, warn() {}, error() {} };
const dir = mkdtempSync(join(tmpdir(), "multi-bot-mentions-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const deployment = { identity: { assistant_name: "Botley" }, deployment: { name: "test" }, history: { db_path: join(dir, "history.db") } };

function fakeClient() {
  const names = { [PEER]: "PeerBot", [ALEX]: "Alex" };
  return {
    auth: { test: async () => ({ ok: true, user_id: BOT }) },
    users: { info: async ({ user }) => ({ ok: true, user: { id: user, name: names[user] || user, real_name: names[user] || user, profile: { email: `${user}@example.com` } } }) },
    conversations: {
      info: async ({ channel }) => ({ ok: true, channel: { id: channel, name: "tech-chat" } }),
      replies: async () => ({ ok: true, messages: [] }),
      history: async () => ({ ok: true, messages: [] }),
    },
    chat: { postMessage: async () => ({ ok: true, ts: "2.000" }), update: async () => ({ ok: true }) },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
  };
}

// Runs a channel @mention through processMessage and returns what the turn handler received.
async function turnFor(text) {
  const turns = [];
  const ws = new SlackWorkspaceClient({
    deployment,
    workspace: "test-workspace",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: quiet,
    turnHandler: async (args) => { turns.push(args); return { text: "ok" }; },
  });
  ws.workspaceId = "T_TEST";
  ws.botUserId = BOT;
  const event = { type: "app_mention", channel: "C_AI", channel_type: "channel", user: ALEX, ts: "1763300000.000100", text };
  await ws.processMessage({ event, client: fakeClient(), say: async () => {}, forceReply: false });
  assert.equal(turns.length, 1, `expected one turn for: ${text}`);
  return turns[0];
}

const promptFor = ({ context }) => buildSystemPromptParts({ config: deployment, context, profile: null, memories: [], history: [] }).dynamic;

test("@Botley @PeerBot asks both, @Botley stays visible first", async () => {
  const turn = await turnFor(`<@${BOT}> <@${PEER}> what do you think of https://example.com/project?`);
  assert.match(turn.text, /^@Botley @PeerBot \(U0PEER001\) what do you think/);
  assert.equal(turn.context.isBotMention, true);
  assert.match(promptFor(turn), /## Direct Mention\nThis message @mentioned you \(Botley\)/);
});

test("@PeerBot @Botley: the asked-both order survives", async () => {
  const turn = await turnFor(`<@${PEER}> <@${BOT}> what do you think of this?`);
  assert.match(turn.text, /^@PeerBot \(U0PEER001\) @Botley what do you think of this\?$/);
  assert.equal(turn.context.isBotMention, true);
});

// Whether "referenced" reads differently from "asked" is the model's call; slack-multi-bot-mentions.live.test.mjs covers that.
test("@PeerBot what do you think of @Botley: @Botley stays where it was written", async () => {
  const turn = await turnFor(`<@${PEER}> what do you think of <@${BOT}>?`);
  assert.match(turn.text, /^@PeerBot \(U0PEER001\) what do you think of @Botley\?$/);
  assert.equal(turn.context.isBotMention, true);
});

test("a lone opening @Botley is still dropped so the request reads cleanly", async () => {
  const turn = await turnFor(`<@${BOT}> what do you think of this?`);
  assert.equal(turn.text, "what do you think of this?");
  assert.equal(turn.context.isBotMention, true);
  assert.equal(turn.context.mentionsOther, false);
});

test("multi-mention channel turn sets context.mentionsOther and defers upfront placeholder", async () => {
  const posted = [];
  const ws = new SlackWorkspaceClient({
    deployment,
    workspace: "test-workspace",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: quiet,
    turnHandler: async (args) => {
      assert.equal(args.context.mentionsOther, true);
      await args.onToolEvent({ name: "web_fetch", status: "running" });
      return { text: "", silent: true };
    },
  });
  ws.workspaceId = "T_TEST";
  ws.botUserId = BOT;
  const client = fakeClient();
  client.chat.postMessage = async (arg) => { posted.push(arg); return { ok: true, ts: "2.000" }; };
  await ws.processMessage({
    event: { type: "app_mention", channel: "C_AI", channel_type: "channel", user: ALEX, ts: "1763300000.000200", text: `<@${PEER}> what do you think of <@${BOT}>?` },
    client,
    say: async () => {},
    forceReply: false,
  });
  assert.equal(posted.length, 0);
});
