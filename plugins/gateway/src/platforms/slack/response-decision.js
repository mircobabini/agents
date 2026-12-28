import { generateText } from "ai";
import { getLanguageModel } from "../../providers/language-model.js";
import { isDecisionsModel } from "../../providers/decisions.js";
import { decideCategory } from "../../runtime/ambient-classifier.js";
import { AUTO_CLASSIFIER_MODEL_ID } from "../../providers/catalog.js";
import { detectStopCommand } from "../../runtime/thread-utils.js";

const MENTION_PATTERN = /<@[A-Za-z0-9_-]+>/;

// May 2026 decision (AutoMem 26be4071): suppress auto-respond when a watched
// thread is mid human-to-human exchange. @mention is the reliable override;
// bare "?" detection was rejected as too fragile (false fires on normal Q&A).
export const THREAD_COOLDOWN_MS = 5 * 60 * 1000;
export const THREAD_COOLDOWN_HUMAN_MSGS = 3;

function buildSystemPrompt(assistantName) {
  return `You are ${assistantName}, a helpful AI assistant participating in a Slack thread.

Given the thread context and a new message, determine if you should respond.

Guidelines:
- Respond if the message is directed at you (@mention, direct question, asking for your input)
- Respond if it's a clarification question about something you said
- Respond to a follow-up question or request from the person you just answered, even when you think your previous reply already covered it: they are asking you, and "I already said that" is not a reason to stay silent
- IMPORTANT: If the message @mentions or addresses another person/bot, it is probably NOT directed at you
- If another bot replied to a message that asked both of you or asked everyone, still respond with your own answer
- Don't respond if it's a side conversation between other people
- Don't respond to acknowledgments, reactions, or filler messages
- Don't respond to messages that don't need your input

Respond with ONLY a JSON object:
{ "respond": true/false, "reason": "brief explanation" }`;
}

function messageTsMs(message) {
  // Slack ts is "<seconds>.<micro>" — parseFloat → seconds.
  const raw = message?.ts ?? message?.timestamp;
  if (raw == null || raw === "") return null;
  const n = typeof raw === "number" ? raw : parseFloat(raw);
  if (!Number.isFinite(n)) return null;
  // Discord-style ms epoch is > 1e12; Slack seconds are ~1e9.
  return n > 1e12 ? n : n * 1000;
}

function isBotMessage(message, botId) {
  return Boolean(message?.bot_id) || (botId && message?.user === botId);
}

// "Can you…", "Could you please…", "Please…": a request, not "Can't reproduce" or "Will do".
const REQUEST_OPENERS = /^((can|could|would|will)\s+you\b|please\b)/i;
// "Sam, did you…" / "Sam: …" is addressed to someone else by name.
const NAME_ADDRESS = /^[A-Z][\w.'-]*\s*[,:]/;

/**
 * One new message, sent right after this bot's reply, by the person that
 * reply answered, phrased as a question or request. That is a follow-up for
 * the bot and never needs the classifier, which has judged such asks
 * "redundant" when the earlier reply seemed to cover them. A question from
 * someone else, after other humans have spoken, after another bot's post,
 * or opening with a name still goes to the classifier.
 */
export function isFollowUpToBot({ newMessages = [], threadMessages = [], botId } = {}) {
  if (!botId || newMessages.length !== 1 || !threadMessages.length) return false;
  const latest = newMessages[0];
  const idx = threadMessages.findIndex((m) => m.ts === latest.ts);
  if (idx < 1 || threadMessages[idx - 1]?.user !== botId) return false;
  const answered = threadMessages.slice(0, idx - 1).reverse().find((m) => !isBotMessage(m, botId));
  if (!answered || !latest.user || answered.user !== latest.user) return false;
  const text = String(latest.text || "").trim();
  if (NAME_ADDRESS.test(text) || /<[!@#]/.test(text)) return false;
  return /\?\s*$/.test(text) || REQUEST_OPENERS.test(text);
}

/**
 * True when 3+ human messages have landed since the bot's last reply inside a
 * 5-minute window ending at the latest message. Used to stay out of human Q&A.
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
    // Missing timestamps still count — better to suppress than barge in.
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

export async function shouldRespond({ newMessages, lastBotMessage, threadMessages, botId, assistantName = "Assistant", modelId = AUTO_CLASSIFIER_MODEL_ID }) {
  if (!newMessages?.length) return { respond: false, reason: "no new messages" };

  const latestMessage = newMessages[newMessages.length - 1];
  if (latestMessage.user === botId || latestMessage.bot_id) {
    return { respond: false, reason: "message from self or bot" };
  }

  const text = latestMessage.text || "";
  if (detectStopCommand(text, assistantName)) {
    return { respond: true, action: "stop", reason: "user requested stop" };
  }

  const mentionsSelf = botId && text.includes(`<@${botId}>`);
  const mentionsOther = MENTION_PATTERN.test(text) && !mentionsSelf;
  if (mentionsSelf) return { respond: true, action: "respond", reason: `explicit mention of ${assistantName}` };

  if (isDirectAddress(text, assistantName) && !mentionsOther) {
    return { respond: true, action: "respond", reason: "direct address" };
  }
  if (!mentionsOther && isFollowUpToBot({ newMessages, threadMessages, botId })) {
    return { respond: true, action: "respond", reason: "follow-up from the person just answered" };
  }

  // Busy human exchange → stay out (no bare-"?" auto-respond).
  const context = threadMessages?.length ? threadMessages : newMessages;
  if (isThreadBusy({ threadMessages: context, botId })) {
    return { respond: false, action: "ignore", reason: "suppressed:thread_busy" };
  }

  if (text.length > 2) {
    return await evaluateWithLlm({ newMessages, lastBotMessage, threadMessages, botId, mentionsOther, assistantName, modelId });
  }

  return { respond: false, reason: "too short to evaluate" };
}

async function evaluateWithLlm({ newMessages, lastBotMessage, threadMessages, botId, mentionsOther, assistantName, modelId = AUTO_CLASSIFIER_MODEL_ID }) {
  const contextMessages = (threadMessages || newMessages).slice(-8);
  const threadContext = contextMessages
    .map((m) => {
      let name;
      if (m.user === botId) name = assistantName;
      else if (m.bot_id) name = `Bot(${m.userName || m.username || m.user || "other"})`;
      else name = m.userName ? `${m.userName} (${m.user || "unknown"})` : `User(${m.user || "unknown"})`;
      return `${name}: ${(m.text || "").slice(0, 500)}`;
    })
    .join("\n");

  const userMessage = newMessages[newMessages.length - 1];
  const mentionsNote = mentionsOther ? "\nNote: This message @mentions another user/bot. It is likely directed at them, not at you.\n" : "";
  const evaluationPrompt = `Thread context (recent messages):\n${threadContext}\n\nMy last response: ${lastBotMessage || "No previous response"}\n${mentionsNote}\nNew message to evaluate: User(${userMessage.user || "unknown"}): ${userMessage.text}`;

  try {
    if (isDecisionsModel(modelId)) {
      const choice = await decideCategory({ modelId, system: buildSystemPrompt(assistantName), prompt: evaluationPrompt, categories: ["respond", "ignore"] });
      return { respond: choice === "respond", action: choice, reason: `decisions:${modelId}` };
    }
    const model = getLanguageModel(modelId);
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
