import { test } from "node:test";
import assert from "node:assert/strict";
import { getSharedSlackSettings } from "../src/platforms/slack/config.js";

test("getSharedSlackSettings defaults everything enabled", () => {
  const def = getSharedSlackSettings({});
  assert.equal(def.socket_mode, true);
  assert.equal(def.mention_required_in_channels, true);
  assert.equal(def.respond_in_dms, true);
  assert.equal(def.dm_admin_notify, true);
  assert.equal(def.dm_refused_notify, true);
  assert.equal(def.thread_replies, true);
});

test("getSharedSlackSettings respects explicit false", () => {
  const custom = getSharedSlackSettings({
    socket_mode: false,
    mention_required_in_channels: false,
    respond_in_dms: false,
    dm_admin_notify: false,
    dm_refused_notify: false,
    thread_replies: false,
  });
  assert.equal(custom.socket_mode, false);
  assert.equal(custom.mention_required_in_channels, false);
  assert.equal(custom.respond_in_dms, false);
  assert.equal(custom.dm_admin_notify, false);
  assert.equal(custom.dm_refused_notify, false);
  assert.equal(custom.thread_replies, false);
});
