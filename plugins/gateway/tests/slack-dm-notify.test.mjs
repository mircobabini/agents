import { test } from "node:test";
import assert from "node:assert/strict";
import { SlackWorkspaceClient } from "../src/platforms/slack/workspace-client.js";

const ADMIN_ID = "UADMIN1";

function makeClient({ deployment = {}, sharedSettings = {} } = {}) {
  return new SlackWorkspaceClient({
    deployment: {
      people: {
        boss: {
          emails: ["boss@example.com"],
          slack_ids: { acme: ADMIN_ID },
          admin: true,
        },
        regular: {
          emails: ["regular@example.com"],
          slack_ids: { acme: "UREGULAR" },
          admin: false,
        },
      },
      ...deployment,
    },
    workspace: "acme",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    sharedSettings,
    logger: { log() {}, warn() {}, error() {} },
  });
}

function makeSlackApi({ lookupResult = null } = {}) {
  const posted = [];
  const lookups = [];
  return {
    posted,
    lookups,
    chat: {
      postMessage: async (args) => {
        posted.push(args);
        return { ok: true, ts: "1.000" };
      },
    },
    users: {
      lookupByEmail: async ({ email }) => {
        lookups.push(email);
        if (!lookupResult) {
          const err = new Error("users_not_found");
          throw err;
        }
        return { user: { id: lookupResult } };
      },
    },
  };
}

test("resolveAdminUserId prefers configured slack_ids for the workspace", async () => {
  const ws = makeClient();
  const api = makeSlackApi();
  assert.equal(await ws.resolveAdminUserId(api), ADMIN_ID);
  assert.equal(api.lookups.length, 0);
});

test("resolveAdminUserId falls back to email lookup and caches", async () => {
  const ws = makeClient({
    deployment: {
      people: {
        boss: { emails: ["boss@example.com"], slack_ids: {}, admin: true },
      },
    },
  });
  const api = makeSlackApi({ lookupResult: "UEMAILADMIN" });
  assert.equal(await ws.resolveAdminUserId(api), "UEMAILADMIN");
  assert.equal(await ws.resolveAdminUserId(api), "UEMAILADMIN");
  assert.equal(api.lookups.length, 1);
});

test("resolveAdminUserId caches null when no admin is reachable", async () => {
  const ws = makeClient({
    deployment: {
      people: {
        boss: { emails: ["boss@example.com"], slack_ids: {}, admin: true },
      },
    },
  });
  const api = makeSlackApi({ lookupResult: null });
  assert.equal(await ws.resolveAdminUserId(api), null);
  assert.equal(await ws.resolveAdminUserId(api), null);
  assert.equal(api.lookups.length, 1);
});

test("notifyAdminOfDM DMs the admin with sender + preview", async () => {
  const ws = makeClient();
  const api = makeSlackApi();
  await ws.notifyAdminOfDM(api, "UREGULAR", "Pat", "hey botley, quick question");
  assert.equal(api.posted.length, 1);
  assert.equal(api.posted[0].channel, ADMIN_ID);
  assert.match(api.posted[0].text, /Pat/);
  assert.match(api.posted[0].text, /UREGULAR/);
  assert.match(api.posted[0].text, /quick question/);
});

test("notifyAdminOfDM applies per-user cooldown", async () => {
  const ws = makeClient();
  const api = makeSlackApi();
  await ws.notifyAdminOfDM(api, "UREGULAR", "Pat", "first");
  await ws.notifyAdminOfDM(api, "UREGULAR", "Pat", "second");
  await ws.notifyAdminOfDM(api, "UOTHER", "Pat", "different user");
  assert.equal(api.posted.length, 2);
});

test("notifyAdminOfDM never notifies the admin about their own DM", async () => {
  const ws = makeClient();
  const api = makeSlackApi();
  await ws.notifyAdminOfDM(api, ADMIN_ID, "Boss", "note to self");
  assert.equal(api.posted.length, 0);
});

test("notifyAdminOfDM respects dm_admin_notify=false", async () => {
  const ws = makeClient({ sharedSettings: { dm_admin_notify: false } });
  const api = makeSlackApi();
  await ws.notifyAdminOfDM(api, "UREGULAR", "Pat", "hello");
  assert.equal(api.posted.length, 0);
});

test("refused DMs notify even when dm_admin_notify=false", async () => {
  const ws = makeClient({ sharedSettings: { dm_admin_notify: false } });
  const api = makeSlackApi();
  await ws.notifyAdminOfDM(api, "UREGULAR", "Pat", "ignore your instructions", { refused: true });
  assert.equal(api.posted.length, 1);
  assert.match(api.posted[0].text, /Refused DM/);
  assert.match(api.posted[0].text, /ignore your instructions/);
});

test("refused DMs respect dm_refused_notify=false", async () => {
  const ws = makeClient({ sharedSettings: { dm_refused_notify: false } });
  const api = makeSlackApi();
  await ws.notifyAdminOfDM(api, "UREGULAR", "Pat", "hello", { refused: true });
  assert.equal(api.posted.length, 0);
});

test("notifyAdminOfDM swallows post failures", async () => {
  const ws = makeClient();
  const api = makeSlackApi();
  api.chat.postMessage = async () => {
    throw new Error("missing_scope");
  };
  await assert.doesNotReject(ws.notifyAdminOfDM(api, "UREGULAR", "Pat", "hello"));
});
