import { generateText } from "ai";
import { getLanguageModel } from "../../providers/language-model.js";
import { AUTO_CLASSIFIER_MODEL_ID } from "../../providers/catalog.js";
import { detectStopCommand } from "../../runtime/thread-utils.js";

const MENTION_PATTERN = /<@[!&]?\d+>/;

// Shared with Slack: suppress auto-respond during human-to-human exchanges.
// @mention / direct address remain the reliable overrides; bare "?" is not.
export const THREAD_COOLDOWN_MS = 5 * 60 * 1000;
export const THREAD_COOLDOWN_HUMAN_MSGS = 3;

function buildSystemPrompt(assistantName) {
  return `You are ${assistantName}, a helpful AI assistant participating in a Discord thread.

Given the thread context and a new message, determine if you should respond.

Guidelines:
- Respond if the message is directed at you (@mention, direct question, asking for your input)
- Respond if it's a clarification question about something you said
- IMPORTANT: If the message @mentions or addresses another person/bot, it is probably NOT directed at you
- If another bot replied to a message that asked both of you or asked everyone, still respond with your own answer
- Don't respond if it's a side conversation between other people
- Don't respond to acknowledgments, reactions, or filler messages
- Don't respond to messages that don't need your input

Respond with ONLY a JSON object:
{ "respond": true/false, "reason": "brief explanation" }`;
}

// Discord epoch for snowflake → ms conversion (2015-01-01T00:00:00.000Z).
const DISCORD_EPOCH_MS = 1_420_070_400_000;

function messageTsMs(message) {
  const raw = message?.ts ?? message?.timestamp ?? message?.createdTimestamp;
  if (raw == null || raw === "") return null;
  if (raw instanceof Date) return raw.getTime();

  // Prefer an explicit createdTimestamp if present alongside a snowflake ts.
  if (message?.createdTimestamp != null && Number.isFinite(Number(message.createdTimestamp))) {
    return Number(message.createdTimestamp);
  }

  if (typeof raw === "bigint") {
    return Number(raw >> 22n) + DISCORD_EPOCH_MS;
  }

  if (typeof raw === "number") {
    // Snowflakes are ~1e17–1e18; real ms epochs are ~1e12–1e13; Slack secs ~1e9.
    if (raw >= 1e16) return Number(BigInt(Math.trunc(raw)) >> 22n) + DISCORD_EPOCH_MS;
    if (raw > 1e12) return raw;
    return raw * 1000;
  }

  const s = String(raw).trim();
  if (/^\d{17,20}$/.test(s)) {
    try {
      return Number(BigInt(s) >> 22n) + DISCORD_EPOCH_MS;
    } catch {
      return null;
    }
  }
  const asNum = parseFloat(s);
  if (Number.isFinite(asNum)) {
    if (asNum >= 1e16) return Number(BigInt(Math.trunc(asNum)) >> 22n) + DISCORD_EPOCH_MS;
    if (asNum > 1e12) return asNum;
    return asNum * 1000;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function isBotMessage(message, botId) {
  return Boolean(message?.isBot) || (botId && message?.user_id === botId);
}

/**
 * True when 3+ human messages have landed since the bot's last reply inside a
 * 5-minute window ending at the latest message.
 */
export function isThreadBusy({ threadMessages = [], botId, nowMs } = {}) {
  if (!threadMessages.length) return false;

  const latest = threadMessages[threadMessages.length - 1];
  const anchorMs = nowMs ?? messageTsMs(latest) ?? Date.now();
  const windowStart = anchorMs - THREAD_COOLDOWN_MS;

  let lastBotIdx = -1;
  for (let i = threadMessages.length - 1; i >= 0; i -= 1) {
    if (isBotMessage(threadMessages[i], botId)) {
      lastBotIdx = i;
      break;
    }
  }

  const afterBot = lastBotIdx >= 0 ? threadMessages.slice(lastBotIdx + 1) : threadMessages;
  const humansInWindow = afterBot.filter((m) => {
    if (isBotMessage(m, botId)) return false;
    const ts = messageTsMs(m);
    if (ts == null) return true;
    return ts >= windowStart && ts <= anchorMs + 1000;
  });

  return humansInWindow.length >= THREAD_COOLDOWN_HUMAN_MSGS;
}

export function isDirectAddress(text, assistantName = "Assistant") {
  const name = String(assistantName || "").trim();
  if (!name) return false;
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^(?:(?:hey|hi|hello)[,\\s]+)?@?${escapedName}(?=$|[\\s,:!?.])`, "i").test(String(text || "").trim());
}

/**
 * newMessages / threadMessages are runtime-shaped entries: { user_id, user_name,
 * content, ts, isBot }. botId is the bot's Discord user id.
 */
export async function shouldRespond({ newMessages, lastBotMessage, threadMessages, botId, assistantName = "Assistant" }) {
  if (!newMessages?.length) return { respond: false, reason: "no new messages" };

  const latest = newMessages[newMessages.length - 1];
  if (latest.user_id === botId || latest.isBot) {
    return { respond: false, reason: "message from self or bot" };
  }

  const text = latest.content || "";
  if (detectStopCommand(text, assistantName)) {
    return { respond: true, action: "stop", reason: "user requested stop" };
  }

  const mentionsSelf = botId && (text.includes(`<@${botId}>`) || text.includes(`<@!${botId}>`));
  const mentionsOther = MENTION_PATTERN.test(text) && !mentionsSelf;
  if (mentionsSelf) return { respond: true, action: "respond", reason: `explicit mention of ${assistantName}` };

  if (isDirectAddress(text, assistantName) && !mentionsOther) return { respond: true, action: "respond", reason: "direct address" };

  const context = threadMessages?.length ? threadMessages : newMessages;
  if (isThreadBusy({ threadMessages: context, botId })) {
    return { respond: false, action: "ignore", reason: "suppressed:thread_busy" };
  }

  if (text.length > 2) {
    return await evaluateWithLlm({ newMessages, lastBotMessage, threadMessages, botId, mentionsOther, assistantName });
  }
  return { respond: false, reason: "too short to evaluate" };
}

async function evaluateWithLlm({ newMessages, lastBotMessage, threadMessages, botId, mentionsOther, assistantName }) {
  const contextMessages = (threadMessages || newMessages).slice(-8);
  const threadContext = contextMessages
    .map((m) => {
      let name;
      if (m.user_id === botId) name = assistantName;
      else if (m.isBot) name = `Bot(${m.user_name || m.user_id || "other"})`;
      else name = `User(${m.user_name || m.user_id || "unknown"})`;
      return `${name}: ${(m.content || "").slice(0, 500)}`;
    })
    .join("\n");

  const userMessage = newMessages[newMessages.length - 1];
  const mentionsNote = mentionsOther ? "\nNote: This message @mentions another user/bot. It is likely directed at them, not at you.\n" : "";
  const evaluationPrompt = `Thread context (recent messages):\n${threadContext}\n\nMy last response: ${lastBotMessage || "No previous response"}\n${mentionsNote}\nNew message to evaluate: User(${userMessage.user_name || userMessage.user_id || "unknown"}): ${userMessage.content}`;

  try {
    const model = getLanguageModel(AUTO_CLASSIFIER_MODEL_ID);
    const { text } = await generateText({
      model,
      system: buildSystemPrompt(assistantName),
      prompt: evaluationPrompt,
      temperature: 0,
      maxOutputTokens: 120,
    });
    const parsed = JSON.parse(text);
    return {
      respond: parsed.respond === true,
      action: parsed.respond ? "respond" : "ignore",
      reason: parsed.reason || "LLM decision",
    };
  } catch {
    return { respond: false, action: "ignore", reason: "LLM evaluation failed" };
  }
}
