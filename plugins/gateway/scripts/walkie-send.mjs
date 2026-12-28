#!/usr/bin/env node
// Operator-initiated proactive walkie send. Publishes one message to a watched
// channel AS the gateway's own assistant identity (botUserId), so the gateway's
// own `walkie watch` skips it as a self-echo (fromId === botUserId) instead of
// treating it as inbound and answering its own message. The PEER's gateway sees
// it as a normal inbound and replies. Mirror of scripts/slack-send.mjs.
//
// Usage:
//   node scripts/walkie-send.mjs <channel-id> "message text"
//   echo "message text" | node scripts/walkie-send.mjs <channel-id>
import { loadEnv } from "../src/env.js";
import { loadDeploymentConfig } from "../src/config/load-config.js";
import { normalizeWalkieConfig } from "../src/platforms/walkie/config.js";
import { sendWalkieMessage } from "../src/platforms/walkie/helpers.js";

loadEnv();

const [channelId, ...rest] = process.argv.slice(2);
if (!channelId) {
  console.error("usage: node scripts/walkie-send.mjs <channel-id> \"message\"");
  process.exit(1);
}

let text = rest.join(" ").trim();
if (!text && !process.stdin.isTTY) {
  text = await new Promise((resolve) => {
    let buf = "";
    process.stdin.on("data", (d) => (buf += d));
    process.stdin.on("end", () => resolve(buf.trim()));
  });
}
if (!text) {
  console.error("walkie-send: no message text provided");
  process.exit(1);
}

const config = loadDeploymentConfig(process.env.STRANGER_AGENTS_GATEWAY_DEPLOYMENT || "local");
const botUserId = config?.identity?.assistant_name || "assistant";
const walkie = normalizeWalkieConfig(config.platforms?.walkie, { warn: () => {} });
const channel = (walkie?.channels || []).find((c) => c.id === channelId);
if (!channel) {
  console.error(`walkie-send: channel "${channelId}" not found or not enabled in deployment config`);
  process.exit(1);
}

const out = await sendWalkieMessage({
  bin: walkie.bin || "walkie",
  channel: channel.id,
  secret: channel.secret,
  text,
  walkieId: botUserId,
});
console.log(`sent to #${channel.id} as "${botUserId}" (${Buffer.byteLength(text, "utf8")} bytes)`);
if (out) console.log(out);
