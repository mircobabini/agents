#!/usr/bin/env node
// slack-send.mjs — CLI for sending Slack messages and uploading files via the
// workspace bot tokens that already live in this repo's
// .env. Designed to be invoked from outside the running gateway service so
// other tools (agent skills, cron jobs, ad-hoc scripts) can post to Slack
// without standing up another bot.
//
// Usage:
//   node scripts/slack-send.mjs dm <email> "<message>" [--file PATH] [--workspace acme]
//   node scripts/slack-send.mjs post <channel-id> "<message>" [--thread-ts TS] [--file PATH] [--workspace acme]
//   node scripts/slack-send.mjs auth [--workspace acme]
//
// Workspaces map to env vars by uppercased prefix: acme -> ACME_SLACK_BOT_TOKEN.
// Default workspace: process.env.SLACK_DEFAULT_WORKSPACE (or pass --workspace).

import { WebClient } from "@slack/web-api";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { loadEnv } from "../src/env.js";

loadEnv();

function usage(exitCode = 1) {
  console.error(
    [
      "Usage:",
      "  slack-send dm <email> \"<message>\" [--file PATH] [--workspace acme]",
      "  slack-send post <channel-id> \"<message>\" [--thread-ts TS] [--file PATH] [--workspace acme]",
      "  slack-send auth [--workspace acme]",
    ].join("\n"),
  );
  process.exit(exitCode);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          flags[arg.slice(2)] = true;
        } else {
          flags[arg.slice(2)] = next;
          i += 1;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function resolveWorkspace(flag) {
  const ws = (flag || process.env.SLACK_DEFAULT_WORKSPACE || "")
    .toLowerCase()
    .trim();
  if (!ws) {
    throw new Error(
      "Missing workspace: pass --workspace <name> or set SLACK_DEFAULT_WORKSPACE.",
    );
  }
  const envName = `${ws.toUpperCase()}_SLACK_BOT_TOKEN`;
  const token = process.env[envName];
  if (!token) {
    throw new Error(
      `No bot token for workspace "${ws}". Expected env var ${envName} to be set.`,
    );
  }
  return { workspace: ws, token, envName };
}

function buildClient(token) {
  return new WebClient(token, { retryConfig: { retries: 2 } });
}

function explainSlackError(error) {
  // Slack's WebAPI errors put the structured payload at error.data
  const data = error?.data || {};
  const code = data.error || error?.code;
  if (code === "missing_scope") {
    const needed = data.needed || "(unknown)";
    const have = data.provided || "(unknown)";
    return `Slack rejected the call: missing_scope. Needed: ${needed}. Have: ${have}. Add the scope to the Slack app manifest and reinstall the bot.`;
  }
  if (code === "users_not_found") {
    return "Slack could not find that user by email. Confirm they're in the workspace.";
  }
  if (code === "channel_not_found") {
    return "Slack could not find that channel. Confirm the channel ID and that the bot is a member.";
  }
  if (code === "not_in_channel") {
    return "Bot is not a member of that channel. Invite the bot first.";
  }
  if (code) {
    return `Slack API error: ${code}.`;
  }
  return error?.message || String(error);
}

async function resolveDmChannel(client, email) {
  // With im:write granted on the bot, conversations.open returns the proper
  // ^[CGDZ] channel ID for the DM (creating it if needed). Use that channel
  // ID for both chat.postMessage and files.uploadV2 so the file ships as a
  // single message with the text as initial_comment.
  const lookup = await client.users.lookupByEmail({ email });
  const userId = lookup.user?.id;
  if (!userId) {
    throw new Error(`Could not find Slack user for email ${email}.`);
  }
  const opened = await client.conversations.open({ users: userId });
  const channelId = opened.channel?.id;
  if (!channelId) {
    throw new Error(`Could not open DM channel with ${email} (id ${userId}).`);
  }
  return { userId, channelId };
}

async function postMessageWithOptionalFile({
  client,
  channelId,
  text,
  threadTs,
  filePath,
}) {
  if (!filePath) {
    const resp = await client.chat.postMessage({
      channel: channelId,
      text,
      thread_ts: threadTs || undefined,
    });
    return { kind: "message", ts: resp.ts, channel: resp.channel };
  }

  // With a real channel ID, files.uploadV2 takes the text as initial_comment
  // and posts the whole thing as a single Slack message.
  const absPath = path.resolve(filePath);
  statSync(absPath); // throws if missing
  const fileBuffer = readFileSync(absPath);
  const filename = path.basename(absPath);

  const resp = await client.files.uploadV2({
    channel_id: channelId,
    thread_ts: threadTs || undefined,
    initial_comment: text,
    filename,
    file: fileBuffer,
  });
  return { kind: "file", file: resp.files?.[0]?.files?.[0] || resp.file };
}

async function cmdAuth(flags) {
  const { workspace, token, envName } = resolveWorkspace(flags.workspace);
  const client = buildClient(token);
  const resp = await client.auth.test();
  console.log(
    JSON.stringify(
      {
        workspace,
        envName,
        ok: resp.ok,
        team: resp.team,
        team_id: resp.team_id,
        user: resp.user,
        user_id: resp.user_id,
        bot_id: resp.bot_id,
        url: resp.url,
      },
      null,
      2,
    ),
  );
}

async function cmdDm(positional, flags) {
  const [email, message] = positional;
  if (!email || !message) usage();
  const { workspace, token } = resolveWorkspace(flags.workspace);
  const client = buildClient(token);
  const { userId, channelId } = await resolveDmChannel(client, email);
  const result = await postMessageWithOptionalFile({
    client,
    channelId,
    text: message,
    threadTs: null,
    filePath: flags.file || null,
  });
  console.log(
    JSON.stringify(
      { ok: true, workspace, recipient: email, userId, channelId, result },
      null,
      2,
    ),
  );
}

async function cmdPost(positional, flags) {
  const [channelId, message] = positional;
  if (!channelId || !message) usage();
  const { workspace, token } = resolveWorkspace(flags.workspace);
  const client = buildClient(token);
  const result = await postMessageWithOptionalFile({
    client,
    channelId,
    text: message,
    threadTs: flags["thread-ts"] || null,
    filePath: flags.file || null,
  });
  console.log(
    JSON.stringify({ ok: true, workspace, channelId, result }, null, 2),
  );
}

async function main() {
  const [, , command, ...rest] = process.argv;
  if (!command) usage();
  const { positional, flags } = parseArgs(rest);

  try {
    switch (command) {
      case "auth":
        await cmdAuth(flags);
        break;
      case "dm":
        await cmdDm(positional, flags);
        break;
      case "post":
        await cmdPost(positional, flags);
        break;
      default:
        usage();
    }
  } catch (error) {
    console.error(explainSlackError(error));
    process.exit(2);
  }
}

main();
