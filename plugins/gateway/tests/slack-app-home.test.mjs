import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { tmpdir } from "node:os";
import {
  loadSlackAppHome,
  publishSlackHomeError,
  publishSlackHomeErrorSafely,
  resolveSlackAppHomeAccess,
} from "../src/platforms/slack/app-home.js";

test("loadSlackAppHome returns null when no module is configured", async () => {
  assert.equal(await loadSlackAppHome({ platforms: { slack: {} } }), null);
  assert.equal(await loadSlackAppHome({ platforms: { slack: { app_home: { enabled: false, module: "./x.js" } } } }), null);
});

test("loadSlackAppHome loads a relative deployment module", async () => {
  const dir = await mkdir(join(tmpdir(), `slack-home-${Date.now()}`), { recursive: true });
  const modulePath = join(dir, "home.mjs");
  await writeFile(modulePath, `
    export default function buildHome(api) {
      return {
        name: "test-home",
        actionPattern: /^test_/,
        handleOpened: async ({ event }) => ({ user: event.user, workspace: api.workspace }),
        handleAction: async ({ action }) => action.action_id,
      };
    }
  `);

  const handler = await loadSlackAppHome({
    __meta: { configPath: join(dir, "deployment.yaml") },
    platforms: { slack: { app_home: { module: "./home.mjs" } } },
  }, { workspace: "test-workspace" });

  assert.equal(handler.name, "test-home");
  assert.equal(handler.actionPattern.test("test_refresh"), true);
  assert.deepEqual(await handler.handleOpened({ event: { user: "U1" } }), { user: "U1", workspace: "test-workspace" });
  assert.equal(await handler.handleAction({ action: { action_id: "test_refresh" } }), "test_refresh");
});

test("publishSlackHomeError publishes a safe fallback view", async () => {
  const calls = [];
  await publishSlackHomeError({
    views: {
      publish: async (payload) => calls.push(payload),
    },
  }, "U1", "broken");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].user_id, "U1");
  assert.equal(calls[0].view.type, "home");
  assert.match(calls[0].view.blocks[1].text.text, /broken/);
});

test("loadSlackAppHome hands the factory the documented api surface", async () => {
  const dir = await mkdir(join(tmpdir(), `slack-home-api-${Date.now()}`), { recursive: true });
  await writeFile(join(dir, "home.mjs"), `
    export let seen = null;
    export default function buildHome(api) {
      seen = api;
      return { handleOpened: async () => Object.keys(api).sort() };
    }
  `);
  const handler = await loadSlackAppHome({
    __meta: { configPath: join(dir, "deployment.yaml") },
    platforms: { slack: { app_home: { module: "./home.mjs", title: "Team home" } } },
  }, { workspace: "test-workspace" });

  const keys = await handler.handleOpened({ event: { user: "U_TEST_001" } });
  for (const name of ["lookupUser", "resolveSlackUserProfile", "getProfileDefinition", "getUserPluginSecretByEmail", "publishSlackHomeError"]) {
    assert.ok(keys.includes(name), `api.${name} missing`);
  }
  assert.ok(keys.includes("config") && keys.includes("deployment") && keys.includes("workspace"));
  assert.equal(handler.actionPattern.test("app_home_refresh"), true, "default action pattern");
  assert.equal(handler.handleAction, null);
});

test("loadSlackAppHome rejects a missing module or a module without handleOpened", async () => {
  const dir = await mkdir(join(tmpdir(), `slack-home-bad-${Date.now()}`), { recursive: true });
  const meta = { __meta: { configPath: join(dir, "deployment.yaml") } };
  await assert.rejects(
    loadSlackAppHome({ ...meta, platforms: { slack: { app_home: { module: "./nope.mjs" } } } }),
    /module not found/,
  );
  await writeFile(join(dir, "bad.mjs"), "export default function () { return {}; }");
  await assert.rejects(
    loadSlackAppHome({ ...meta, platforms: { slack: { app_home: { module: "./bad.mjs" } } } }),
    /must return handleOpened/,
  );
});

test("loadSlackAppHome fails loudly on an app_home block without a module", async () => {
  await assert.rejects(
    loadSlackAppHome({ platforms: { slack: { app_home: { enabled: true } } } }),
    /app_home\.module must be a non-empty path/,
  );
  await assert.rejects(
    loadSlackAppHome({ platforms: { slack: { app_home: { modul: "./home.mjs" } } } }),
    /app_home\.module must be a non-empty path/,
  );
  await assert.rejects(
    loadSlackAppHome({ platforms: { slack: { app_home: { module: "  " } } } }),
    /app_home\.module must be a non-empty path/,
  );
  await assert.rejects(
    loadSlackAppHome({ platforms: { slack: { app_home: { module: "./x.mjs", allowed_profiles: "ops" } } } }),
    /allowed_profiles must be a list/,
  );
});

test("loadSlackAppHome ignores the undocumented handler key", async () => {
  await assert.rejects(
    loadSlackAppHome({ platforms: { slack: { app_home: { handler: "./home.mjs" } } } }),
    /app_home\.module must be a non-empty path/,
  );
});

test("loadSlackAppHome carries allowed_profiles to the gateway", async () => {
  const dir = await mkdir(join(tmpdir(), `slack-home-acl-${Date.now()}`), { recursive: true });
  await writeFile(join(dir, "home.mjs"), "export default function () { return { handleOpened: async () => {} }; }");
  const meta = { __meta: { configPath: join(dir, "deployment.yaml") } };
  const gated = await loadSlackAppHome({ ...meta, platforms: { slack: { app_home: { module: "./home.mjs", allowed_profiles: ["ops"] } } } });
  assert.deepEqual(gated.allowedProfiles, ["ops"]);
  const open = await loadSlackAppHome({ ...meta, platforms: { slack: { app_home: { module: "./home.mjs" } } } });
  assert.deepEqual(open.allowedProfiles, []);
});

function fakeSlackClient(users) {
  return {
    users: {
      info: async ({ user }) => {
        if (!users[user]) throw new Error("user_not_found");
        return { user: users[user] };
      },
    },
  };
}

const aclDeployment = {
  people: {
    admin_person: { admin: true, slack_ids: { test_ws: "U_ADMIN" } },
    ops_person: { slack_ids: { test_ws: "U_OPS" } },
    chat_person: { slack_ids: { test_ws: "U_CHAT" } },
  },
  acl: { workspaces: { test_ws: { members: { ops_person: "ops" } } } },
  profiles: { named: { ops: { label: "ops" } }, defaults: { chat: { label: "chat" } } },
};

const aclUsers = {
  U_ADMIN: { id: "U_ADMIN", real_name: "Admin Person" },
  U_OPS: { id: "U_OPS", real_name: "Ops Person" },
  U_CHAT: { id: "U_CHAT", real_name: "Chat Person" },
  U_STRANGER: { id: "U_STRANGER", real_name: "Someone Else" },
};

test("resolveSlackAppHomeAccess fails closed outside allowed_profiles", async () => {
  const client = fakeSlackClient(aclUsers);
  const quiet = { warn() {} };
  const check = (userId, allowedProfiles) => resolveSlackAppHomeAccess({
    deployment: aclDeployment, client, userId, workspace: "test_ws", allowedProfiles, logger: quiet,
  });

  const stranger = await check("U_STRANGER", ["ops"]);
  assert.equal(stranger.allowed, false);
  assert.ok(stranger.access, "resolved profile is still reported");

  const missing = await check("U_MISSING", ["ops"]);
  assert.equal(missing.allowed, false, "lookup failure is denied when gated");
  assert.equal(missing.access, null);

  const chat = await check("U_CHAT", ["ops"]);
  assert.equal(chat.allowed, false);
  assert.equal(chat.access.profileName, "chat");

  const ops = await check("U_OPS", ["ops"]);
  assert.equal(ops.allowed, true);
  assert.equal(ops.access.profileName, "ops");

  const admin = await check("U_ADMIN", ["ops"]);
  assert.equal(admin.allowed, true);
  assert.equal(admin.access.permissionLevel, "admin");
});

test("resolveSlackAppHomeAccess without an allowlist passes the profile to the module", async () => {
  const client = fakeSlackClient(aclUsers);
  const result = await resolveSlackAppHomeAccess({
    deployment: aclDeployment, client, userId: "U_STRANGER", workspace: "test_ws", logger: { warn() {} },
  });
  assert.equal(result.allowed, true);
  assert.equal(typeof result.access.profileName, "string");
  const failed = await resolveSlackAppHomeAccess({
    deployment: aclDeployment, client, userId: "U_MISSING", workspace: "test_ws", logger: { warn() {} },
  });
  assert.equal(failed.allowed, true);
  assert.equal(failed.access, null, "module sees null and must treat it as unauthorized");
});

test("publishSlackHomeErrorSafely swallows a failing views.publish", async () => {
  const errors = [];
  await publishSlackHomeErrorSafely({
    views: { publish: async () => { throw new Error("ratelimited"); } },
  }, "U_TEST_001", "broken", { error: (msg) => errors.push(msg) });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /ratelimited/);
});
