import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { buildTools } from "../src/runtime/tools.js";
import { createReminder, getReminder, listReminders, cancelReminder } from "../src/services/reminders/store.js";
import { buildFireText, processDueReminders } from "../src/services/reminders/scheduler.js";
import { findConfiguredPerson, resolveDeliveryTarget } from "../src/services/reminders/delivery.js";
import {
  clearFallbackMessengers,
  getMessenger,
  listMessengerKeys,
  registerFallbackMessenger,
  registerMessenger,
  unregisterMessenger,
} from "../src/services/reminders/messengers.js";
import { loadToolPlugins, registerPluginMessengers } from "../src/runtime/tool-plugins.js";

function tempDbPath() {
  return join(mkdtempSync(join(tmpdir(), "gateway-reminder-delivery-")), "messages.db");
}

// Slack-shaped fake with the lookups delivery uses.
function fakeSlack({ users = {}, channels = [] } = {}) {
  const posts = [];
  return {
    posts,
    chat: { async postMessage(args) { posts.push(args); return { ok: true, ts: `${posts.length}.000` }; } },
    users: { async lookupByEmail({ email }) { if (users[email]) return { user: { id: users[email] } }; throw new Error("users_not_found"); } },
    conversations: {
      async open({ users: id }) { return { channel: { id: `D_${id}` } }; },
      async list() { return { channels }; },
    },
  };
}

const deployment = (dbPath, extra = {}) => ({
  deployment: { id: "test" },
  history: { db_path: dbPath },
  people: {
    slack_users: { by_email: {} },
    sam: { name: "Sam Rivera", aliases: ["Sammy"], emails: ["sam@example.com"], slack_ids: { acme: "U0SAMSAM1" } },
    alex: { emails: ["alex@example.com"], slack_ids: { acme: "U0ALEXAL1" }, admin: true },
  },
  reminders: { delivery: { contained_workspaces: ["vault"] } },
  ...extra,
});

const adminAndroid = { platform: "android", workspace: "android", channelId: "android", threadId: "t_1", userId: "alex", userName: "Alex", permissionLevel: "admin", timeZone: "America/New_York" };

test("people config lookup by id, name, alias and email", () => {
  const { people } = deployment("x");
  assert.equal(findConfiguredPerson(people, "sam").id, "sam");
  assert.equal(findConfiguredPerson(people, "sam rivera").id, "sam");
  assert.equal(findConfiguredPerson(people, "SAMMY").id, "sam");
  assert.equal(findConfiguredPerson(people, "alex@example.com").id, "alex");
  assert.equal(findConfiguredPerson(people, "nobody"), null);
  assert.equal(findConfiguredPerson(people, "slack_users"), null);
});

test("resolveDeliveryTarget: DM by people config, by email, channel by name, and the guards", async () => {
  const dbPath = tempDbPath();
  const acme = fakeSlack({ users: { "pat@example.com": "U0PATPAT1" }, channels: [{ id: "C0GENERAL", name: "general" }] });
  const vault = fakeSlack();
  const resolveMessenger = (platform, ws) => ({ "slack:acme": acme, "slack:vault": vault })[`${platform}:${ws}`] || null;
  const dep = deployment(dbPath);

  const dm = await resolveDeliveryTarget({ deployment: dep, context: adminAndroid, deliverTo: { workspace: "acme", user: "Sam" }, resolveMessenger });
  assert.deepEqual(dm, { ok: true, platform: "slack", workspace: "acme", channelId: "D_U0SAMSAM1", targetUserId: "U0SAMSAM1", label: "DM to Sam Rivera in acme Slack" });

  const byEmail = await resolveDeliveryTarget({ deployment: dep, context: adminAndroid, deliverTo: { workspace: "acme", user: "pat@example.com" }, resolveMessenger });
  assert.equal(byEmail.targetUserId, "U0PATPAT1");

  const channel = await resolveDeliveryTarget({ deployment: dep, context: adminAndroid, deliverTo: { workspace: "acme", channel: "#general", user: "U0SAMSAM1" }, resolveMessenger });
  assert.equal(channel.channelId, "C0GENERAL");
  assert.equal(channel.targetUserId, "U0SAMSAM1");

  const notAdmin = await resolveDeliveryTarget({ deployment: dep, context: { ...adminAndroid, permissionLevel: "chat" }, deliverTo: { workspace: "acme", user: "sam" }, resolveMessenger });
  assert.equal(notAdmin.ok, false);
  assert.match(notAdmin.error, /Only admins/);

  const unserved = await resolveDeliveryTarget({ deployment: dep, context: adminAndroid, deliverTo: { workspace: "elsewhere", user: "sam" }, resolveMessenger });
  assert.match(unserved.error, /no connection to Slack workspace "elsewhere".*do not improvise/);

  // Content from a contained workspace stays there; same-workspace targets are fine.
  const fromVault = { ...adminAndroid, platform: "slack", workspace: "vault", channelId: "C0VAULT01" };
  const leak = await resolveDeliveryTarget({ deployment: dep, context: fromVault, deliverTo: { workspace: "acme", user: "sam" }, resolveMessenger });
  assert.match(leak.error, /stays in vault/);
  const inVault = await resolveDeliveryTarget({ deployment: dep, context: fromVault, deliverTo: { workspace: "vault", user: "U0SAMSAM1" }, resolveMessenger });
  assert.equal(inVault.ok, true);

  const unknown = await resolveDeliveryTarget({ deployment: dep, context: adminAndroid, deliverTo: { workspace: "acme", user: "Morgan" }, resolveMessenger });
  assert.match(unknown.error, /Could not resolve "Morgan"/);
  const noChannel = await resolveDeliveryTarget({ deployment: dep, context: adminAndroid, deliverTo: { workspace: "acme", channel: "#nope" }, resolveMessenger });
  assert.match(noChannel.error, /not found/);
  assert.match((await resolveDeliveryTarget({ deployment: dep, context: adminAndroid, deliverTo: { workspace: "acme" }, resolveMessenger })).error, /needs a user/);
});

test("targeted reminder fires verbatim with no nudge and confirms back to the creator's thread", async () => {
  const dbPath = tempDbPath();
  const target = fakeSlack();
  const origin = fakeSlack();
  const row = createReminder({
    dbPath,
    platform: "slack", workspace: "acme", channelId: "D_U0SAMSAM1", threadId: null,
    userId: "alex", userName: "Alex", text: "Hi Sam — plug in the heat lamp.",
    dueAt: new Date(Date.now() - 1000).toISOString(), nudgeAfterMinutes: 0, maxNudges: 0,
    delivery: "message", targetUserId: "U0SAMSAM1", targetLabel: "DM to Sam Rivera in acme Slack",
    ownerPlatform: "android", ownerWorkspace: "android", originChannelId: "android", originThreadId: "t_1",
  });
  assert.equal(buildFireText(row), "Hi Sam — plug in the heat lamp.");
  assert.equal(buildFireText({ ...row, channel_id: "C0GENERAL" }), "<@U0SAMSAM1> Hi Sam — plug in the heat lamp.");

  const resolveMessenger = (platform, ws) => (platform === "slack" && ws === "acme" ? target : platform === "android" ? origin : null);
  const result = await processDueReminders({ dbPath, resolveMessenger, logger: { log() {}, warn() {}, error() {} } });
  assert.deepEqual(result, { fired: 1, nudged: 0 });
  assert.deepEqual(target.posts, [{ channel: "D_U0SAMSAM1", thread_ts: undefined, text: "Hi Sam — plug in the heat lamp." }]);
  assert.equal(origin.posts.length, 1);
  assert.equal(origin.posts[0].thread_ts, "t_1");
  assert.match(origin.posts[0].text, /Sent your scheduled message \(#\d+\) — DM to Sam Rivera in acme Slack/);
  const fired = getReminder({ dbPath, id: row.id });
  assert.equal(fired.status, "fired");
  assert.equal(fired.nudge_at, null);
  // A second pass does nothing.
  assert.deepEqual(await processDueReminders({ dbPath, resolveMessenger, logger: { log() {} } }), { fired: 0, nudged: 0 });

  // The creator lists and cancels it from the platform they made it on.
  const later = createReminder({ dbPath, platform: "slack", workspace: "acme", channelId: "D_U0SAMSAM1", userId: "alex", text: "later", dueAt: new Date(Date.now() + 3600e3).toISOString(), delivery: "message", ownerPlatform: "android" });
  assert.deepEqual(listReminders({ dbPath, platform: "android", userId: "alex" }).map((r) => r.id), [row.id, later.id]);
  assert.equal(listReminders({ dbPath, platform: "slack", userId: "alex" }).length, 0);
  assert.equal(cancelReminder({ dbPath, id: later.id, userId: "alex" }), true);
});

test("old reminders tables migrate in place and keep listing", () => {
  const dbPath = tempDbPath();
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE reminders (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, workspace TEXT, channel_id TEXT NOT NULL, thread_id TEXT, user_id TEXT NOT NULL, user_name TEXT, text TEXT NOT NULL, due_at TEXT NOT NULL, status TEXT DEFAULT 'pending', nudge_after_minutes INTEGER, nudge_at TEXT, nudge_count INTEGER DEFAULT 0, max_nudges INTEGER DEFAULT 1, fired_at TEXT, fired_message_ts TEXT, nudge_message_ts TEXT, acked_at TEXT, acked_via TEXT, created_at TEXT)`);
  db.prepare(`INSERT INTO reminders (platform, workspace, channel_id, user_id, text, due_at) VALUES ('slack','acme','D1','U1','old', ?)`).run(new Date(Date.now() + 1e6).toISOString());
  db.close();
  const rows = listReminders({ dbPath, platform: "slack", userId: "U1" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].delivery, "self");
  assert.equal(buildFireText(rows[0]).startsWith("⏰ <@U1> old"), true);
});

test("create_reminder works on android (registered messenger) and schedules deliver_to for admins", async (t) => {
  const dbPath = tempDbPath();
  const dep = deployment(dbPath);
  const target = fakeSlack();
  registerMessenger("android", "android", fakeSlack());
  registerMessenger("slack", "acme", target);
  t.after(() => { unregisterMessenger("android", "android"); unregisterMessenger("slack", "acme"); });
  const acl = { tools: { enabled: true, allow: ["create_reminder", "list_reminders"] } };
  const tools = buildTools({ context: adminAndroid, profile: {}, deployment: dep, acl, client: {} });
  assert.match(tools.create_reminder.description, /never implement a delay with sleep/i);
  assert.match(tools.create_reminder.description, /deliver to: acme/);

  const due = new Date(Date.now() + 3 * 3600e3).toISOString();
  const self = await tools.create_reminder.execute({ text: "Stretch", due_at: due }, {});
  assert.equal(self.ok, true);
  const msg = await tools.create_reminder.execute({ text: "Hi Sam — heat lamp.", due_at: due, deliver_to: { workspace: "acme", user: "sam" } }, {});
  assert.equal(msg.ok, true, msg.error);
  assert.equal(msg.delivers_to, "DM to Sam Rivera in acme Slack");
  const row = getReminder({ dbPath, id: msg.id });
  assert.equal(row.platform, "slack");
  assert.equal(row.channel_id, "D_U0SAMSAM1");
  assert.equal(row.owner_platform, "android");
  assert.equal(row.origin_thread_id, "t_1");
  assert.match(await tools.list_reminders.execute({}, {}), /→ DM to Sam Rivera in acme Slack — Hi Sam/);

  const chatTools = buildTools({ context: { ...adminAndroid, permissionLevel: "chat" }, profile: {}, deployment: dep, acl, client: {} });
  assert.doesNotMatch(chatTools.create_reminder.description, /deliver to:/);
  const denied = await chatTools.create_reminder.execute({ text: "x", due_at: due, deliver_to: { workspace: "acme", user: "sam" } }, {});
  assert.match(denied.error, /Only admins/);

  // Platforms with no messenger still refuse plainly.
  const walkie = buildTools({ context: { ...adminAndroid, platform: "walkie", workspace: "w" }, profile: {}, deployment: dep, acl, client: {} });
  assert.match((await walkie.create_reminder.execute({ text: "x", due_at: due }, {})).error, /can't post back to the walkie platform/);
});

test("plugin messengers register as fallbacks; live clients win", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "plugin-messengers-"));
  writeFileSync(join(dir, "poster.mjs"), `
export default function build() { return {}; }
export async function messengers() {
  const mk = (tag) => ({ tag, chat: { async postMessage() { return { ok: true, ts: "1" }; } } });
  return { "slack:faraway": mk("plugin-faraway"), "slack:local": mk("plugin-local"), "bogus": mk("x") };
}
`);
  const dep = { tools: { plugin_dirs: [dir] } };
  dep.__toolPlugins = await loadToolPlugins(dep);
  const live = { tag: "live-local", chat: { async postMessage() { return { ok: true }; } } };
  registerMessenger("slack", "local", live);
  t.after(() => { unregisterMessenger("slack", "local"); clearFallbackMessengers(); });
  const registered = await registerPluginMessengers(dep, registerFallbackMessenger);
  assert.deepEqual(registered, ["slack:faraway", "slack:local"]);
  assert.equal(getMessenger("slack", "faraway").tag, "plugin-faraway");
  assert.equal(getMessenger("slack", "local").tag, "live-local");
  assert.ok(listMessengerKeys().includes("slack:faraway"));
});
