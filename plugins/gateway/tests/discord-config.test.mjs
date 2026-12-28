import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeDiscordConfig, getSharedDiscordSettings } from "../src/platforms/discord/config.js";

test("normalizeDiscordConfig resolves token, admin, and id lists", () => {
  const out = normalizeDiscordConfig({
    enabled: true,
    bot_token: "TOK",
    admin_id: "123",
    bot_whitelist: "9, 8 ,7",
    guild_allowlist: ["g1", "g2"],
  });
  assert.equal(out.botToken, "TOK");
  assert.equal(out.adminId, "123");
  assert.deepEqual(out.botWhitelist, ["9", "8", "7"]);
  assert.deepEqual(out.guildAllowlist, ["g1", "g2"]);
});

test("normalizeDiscordConfig falls back to DISCORD_BOT_TOKEN env", () => {
  const prev = process.env.DISCORD_BOT_TOKEN;
  process.env.DISCORD_BOT_TOKEN = "ENVTOK";
  try {
    const out = normalizeDiscordConfig({ enabled: true });
    assert.equal(out.botToken, "ENVTOK");
  } finally {
    if (prev === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = prev;
  }
});

test("getSharedDiscordSettings applies defaults and overrides", () => {
  const def = getSharedDiscordSettings({});
  assert.equal(def.mention_required_in_channels, true);
  assert.equal(def.respond_in_dms, true);
  assert.equal(def.dm_admin_notify, true);
  assert.equal(def.final_delivery, "repost");
  assert.equal(def.thread_replies, true);
  assert.equal(def.auto_thread_on_mention, true);
  assert.deepEqual(def.memory_emojis, ["bookmark", "memo", "floppy_disk", "pushpin", "brain"]);
  assert.equal(def.auto_summarize.enabled, false);

  const custom = getSharedDiscordSettings({
    mention_required_in_channels: false,
    respond_in_dms: false,
    dm_admin_notify: false,
    final_delivery: "edit",
    thread_replies: false,
    auto_thread_on_mention: false,
    memory_emojis: ["brain"],
    auto_summarize: { enabled: true, idle_minutes: 45, min_messages: 10 },
  });
  assert.equal(custom.mention_required_in_channels, false);
  assert.equal(custom.respond_in_dms, false);
  assert.equal(custom.dm_admin_notify, false);
  assert.equal(custom.final_delivery, "edit");
  assert.equal(custom.thread_replies, false);
  assert.equal(custom.auto_thread_on_mention, false);
  assert.deepEqual(custom.memory_emojis, ["brain"]);
  assert.equal(custom.auto_summarize.idle_minutes, 45);
  assert.equal(custom.auto_summarize.min_messages, 10);
});

test("empty config never throws", () => {
  assert.doesNotThrow(() => normalizeDiscordConfig(null));
  assert.doesNotThrow(() => getSharedDiscordSettings(null));
});
