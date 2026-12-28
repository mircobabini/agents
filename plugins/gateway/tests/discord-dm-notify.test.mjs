import test from "node:test";
import assert from "node:assert/strict";
import { DiscordClient } from "../src/platforms/discord/client.js";

const ADMIN = "900";
const user = { id: "901", name: "Example User" };

function setup(sharedSettings = {}) {
  const sent = [];
  const fetched = [];
  const warnings = [];
  const client = new DiscordClient({
    deployment: {},
    adminId: ADMIN,
    sharedSettings,
    logger: { log() {}, error() {}, warn(message) { warnings.push(message); } },
  });
  client.client = {
    users: { async fetch(id) { fetched.push(id); return { async send(text) { sent.push(text); } }; } },
  };
  return { client, sent, fetched, warnings };
}

test("DM notification includes sender and quotes every preview line", async () => {
  const { client, sent, fetched } = setup();
  await client.notifyAdminOfDM(user, "first line\n\nthird line");
  assert.deepEqual(fetched, [ADMIN]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /Example User/);
  assert.match(sent[0].content, /901/);
  assert.match(sent[0].content, /\n> first line\n> \n> third line$/);
  assert.deepEqual(sent[0].allowedMentions, { parse: [], repliedUser: false });
});

test("DM notifications suppress mentions in stranger text", async () => {
  const { client, sent } = setup();
  await client.notifyAdminOfDM(user, "<@900> <@&902> @everyone @here");
  assert.match(sent[0].content, /\n> <@900> <@&902> @everyone @here$/);
  assert.deepEqual(sent[0].allowedMentions, { parse: [], repliedUser: false });
});

test("DM notifications use a per-user cooldown", async () => {
  const { client, sent } = setup();
  await client.notifyAdminOfDM(user, "first");
  await client.notifyAdminOfDM(user, "second");
  await client.notifyAdminOfDM({ id: "902", name: "Other User" }, "other");
  assert.equal(sent.length, 2);
  client.dmNotifyCooldowns.set(user.id, Date.now() - 5 * 60 * 1000 - 1);
  await client.notifyAdminOfDM(user, "after cooldown");
  assert.equal(sent.length, 3);
});

test("dm_admin_notify=false suppresses notifications", async () => {
  const { client, sent, fetched } = setup({ dm_admin_notify: false });
  await client.notifyAdminOfDM(user, "hello");
  assert.equal(sent.length, 0);
  assert.equal(fetched.length, 0);
});

test("admin never receives a notification about their own DM", async () => {
  const { client, sent, fetched } = setup();
  await client.notifyAdminOfDM({ id: ADMIN, name: "Admin" }, "note");
  assert.equal(sent.length, 0);
  assert.equal(fetched.length, 0);
});

test("DM notifications swallow fetch and send failures", async () => {
  for (const failFetch of [true, false]) {
    const { client, warnings } = setup();
    client.client.users.fetch = async () => {
      if (failFetch) throw new Error("unreachable");
      return { async send() { throw new Error("blocked"); } };
    };
    await assert.doesNotReject(client.notifyAdminOfDM(user, "hello"));
    assert.equal(warnings.length, 1);
  }
});

test("DM preview truncates to 300 characters", async () => {
  const { client, sent } = setup();
  await client.notifyAdminOfDM(user, "x".repeat(400));
  assert.equal(sent[0].content.split("\n> ")[1].length, 300);
});
