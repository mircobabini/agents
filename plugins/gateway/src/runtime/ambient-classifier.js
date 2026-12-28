import { generateText } from "ai";
import { getLanguageModel } from "../providers/language-model.js";
import { AUTO_CLASSIFIER_MODEL_ID } from "../providers/catalog.js";
import { decide, isDecisionsModel } from "../providers/decisions.js";

// A stalled provider must not hold a reply or a sweep; a timeout is a classifier error.
export const CLASSIFIER_TIMEOUT_MS = 15_000;

// Decides whether an unanswered channel question is one the assistant should
// pick up on its own. The caller has already ruled out staff authors and
// threads a staff member answered; this only judges the message itself.

// Categories that mean "reply"; every other category is a skip.
export const AMBIENT_REPLY_CATEGORIES = ["question", "troubleshooting", "bug_report"];

export const AMBIENT_CATEGORIES = [
  "question",
  "troubleshooting",
  "bug_report",
  "announcement",
  "social",
  "feedback",
  "roadmap",
  "account_specific",
  "site_content",
  "continuation",
  "off_topic",
  "staff_internal",
  "resolved",
];

export function buildAmbientSystemPrompt({ assistantName = "Assistant", product = "", extraGuidance = "" } = {}) {
  const scope = product ? ` about ${product}` : "";
  return `You decide whether ${assistantName}, an AI helper in a community Slack${scope}, should answer a member's channel message that no staff member has answered yet.

Reply (reply: true) when the message is any of these:
- question: how to set up, configure, customize, or use the product, its add-ons, or the platform, payment, or email setup it runs on, including "is it possible", "is it safe to update", "which option should I use", and code or hook questions.
- troubleshooting: something isn't working, an error, or unexpected behavior. Vague reports count; the reply can ask for details.
- bug_report: a member reports a suspected bug in the product's code. The helper can read the code and confirm or explain.
A question still counts when it @mentions a staff member, as long as it is a general product question anyone could answer.

Skip (reply: false) when the message is any of these:
- announcement: news, release notes, or event posts, even from members.
- social: greetings with no question, thanks, shout-outs, showcases, or sharing their own work or tips ("in case this is useful") without asking anything. A rhetorical aside inside a shared tip is not a question.
- feedback: product feedback, UX suggestions, or feature requests aimed at the team (including "are you sure you want it to work this way?"), with no question the helper can answer.
- roadmap: asks about the company's plans, timelines, ETAs, or news that only staff would know.
- account_specific: needs someone to look at their own account, order, billing, refund, or open support ticket, or follows up with a specific staff member about something that person handled (a snippet they gave, a ticket they own). General questions about licenses, plans, pricing, gateway changes, or hiring help are questions, not account_specific.
- site_content: reports broken links, typos, or errors on the company's own website. Asking where a feature or report is found in the product is a question.
- continuation: opens by addressing a staff member by name and picks up an earlier thread or conversation with them (for example "Hi Alex, I posted in the other thread by mistake, continuing here").
- off_topic: not about the product or its domain (legal, insurance, unrelated tech).
- staff_internal: asks staff about the company's internal infrastructure or operations.
- resolved: the asker says they solved it themselves or never mind. A suggestion from another member that the asker hasn't confirmed doesn't count.
${extraGuidance ? `\n${extraGuidance}\n` : ""}
Earlier messages from the same author are background context only; judge the message under review on its own. Never return reply: true because of an earlier message when the message under review is not itself a question, troubleshooting report, or bug report.

Respond with ONLY a JSON object:
{"reply": true|false, "category": "<one category above>", "reason": "<under 20 words>"}`;
}

function clip(text, max) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function buildAmbientPrompt({ question, replies = [], priorFromAuthor = [], channelName = "" }) {
  const lines = [];
  if (channelName) lines.push(`Channel: #${channelName}`);
  if (priorFromAuthor.length) {
    lines.push("Earlier messages from the same author (context):");
    for (const m of priorFromAuthor.slice(-3)) lines.push(`- ${clip(m.text, 300)}`);
  }
  lines.push(`Message under review from ${question.userName || "a member"}:`);
  lines.push(clip(question.text, 3000) || "(no text, attachment only)");
  if (replies.length) {
    lines.push("Replies so far in the thread (none from staff):");
    for (const r of replies.slice(-8)) lines.push(`- ${r.isAuthor ? "asker" : "member"}: ${clip(r.text, 300)}`);
  }
  return lines.join("\n");
}

export function parseAmbientVerdict(text) {
  const raw = String(text || "");
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("no JSON object in classifier output");
  const parsed = JSON.parse(match[0]);
  return {
    reply: parsed.reply === true,
    category: AMBIENT_CATEGORIES.includes(parsed.category) ? parsed.category : "unknown",
    reason: String(parsed.reason || "").slice(0, 200),
  };
}

// `generate` is injectable for tests; it takes { system, prompt } and returns text.
export async function classifyAmbientMessage({
  question,
  replies = [],
  priorFromAuthor = [],
  channelName = "",
  assistantName,
  product,
  extraGuidance,
  modelId = AUTO_CLASSIFIER_MODEL_ID,
  timeoutMs = CLASSIFIER_TIMEOUT_MS,
  generate,
}) {
  const system = buildAmbientSystemPrompt({ assistantName, product, extraGuidance });
  const prompt = buildAmbientPrompt({ question, replies, priorFromAuthor, channelName });
  try {
    if (!generate && isDecisionsModel(modelId)) {
      const category = await decideCategory({ modelId, system, prompt, categories: AMBIENT_CATEGORIES, timeoutMs });
      return { reply: AMBIENT_REPLY_CATEGORIES.includes(category), category, reason: `decisions:${category}`, model: modelId };
    }
    return { ...parseAmbientVerdict(await runClassifier({ system, prompt, modelId, timeoutMs, generate })), model: modelId };
  } catch (error) {
    return { reply: false, category: "error", reason: `classifier failed: ${error.message}`, model: modelId };
  }
}

/**
 * Asks a Decisions model to pick one category for the input, judged by the chat
 * classifier's own rules (its JSON output instructions dropped). decide = injectable for tests.
 */
export async function decideCategory({ modelId, system, prompt, categories, timeoutMs = CLASSIFIER_TIMEOUT_MS, decideImpl = decide }) {
  const rules = String(system || "").replace(/\n*Respond with ONLY a JSON object:[\s\S]*$/, "").trim();
  const criteria = Object.fromEntries(categories.map((c) => [c, `The input is "${c}" as the rules define it.`]));
  const { answers } = await decideImpl({
    modelId,
    timeoutMs,
    state: { rules, input: prompt },
    questions: { category: { type: "choice", instructions: "Which category from the rules fits the input?", criteria } },
  });
  const category = answers?.category?.choice;
  if (!categories.includes(category)) throw new Error("No category in Decisions answer");
  return category;
}

async function runClassifier({ system, prompt, modelId, timeoutMs = CLASSIFIER_TIMEOUT_MS, generate }) {
  const controller = new AbortController();
  let timer;
  try {
    // Deferred so a synchronous throw (e.g. a missing provider key) rejects `call`
    // and the timer below is raced, not left to reject unhandled.
    const call = Promise.resolve().then(() => (generate
      ? generate({ system, prompt, abortSignal: controller.signal })
      : generateText({
        model: getLanguageModel(modelId),
        system,
        prompt,
        temperature: 0,
        // Headroom for reasoning models, which spend output tokens before the JSON.
        maxOutputTokens: 2000,
        abortSignal: controller.signal,
      }).then((result) => result.text)));
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Decides whether a staff member's top-level post that @mentions the
// assistant is asking it for something or only mentions it in passing.

export const MENTION_CATEGORIES = ["addressed", "referenced"];

export function buildMentionSystemPrompt({ assistantName = "Assistant" } = {}) {
  return `${assistantName} is an AI helper in a community Slack. A staff member posted a top-level channel message that @mentions ${assistantName}. Decide whether ${assistantName} should reply.

Reply (reply: true, category "addressed") when the author is talking to ${assistantName}: a question, a request, a task, a test prompt, or a greeting aimed at ${assistantName}. When unsure, reply.

Skip (reply: false, category "referenced") when the author only mentions ${assistantName} while talking to others: announcements, welcome or duty-rotation posts, reminders that members can tag ${assistantName}, or talk about ${assistantName} in the third person, with nothing asked of ${assistantName}.

Respond with ONLY a JSON object:
{"reply": true|false, "category": "addressed"|"referenced", "reason": "<under 20 words>"}`;
}

export function buildMentionPrompt({ text, userName = "", channelName = "" }) {
  const lines = [];
  if (channelName) lines.push(`Channel: #${channelName}`);
  lines.push(`Message from ${userName || "a staff member"}:`);
  lines.push(clip(text, 3000) || "(no text)");
  return lines.join("\n");
}

// Fails open: a classifier error means reply, as an unchecked mention would.
export async function classifyStaffMention({ text, userName, channelName, assistantName, modelId = AUTO_CLASSIFIER_MODEL_ID, timeoutMs = CLASSIFIER_TIMEOUT_MS, generate }) {
  const system = buildMentionSystemPrompt({ assistantName });
  const prompt = buildMentionPrompt({ text, userName, channelName });
  try {
    if (!generate && isDecisionsModel(modelId)) {
      const category = await decideCategory({ modelId, system, prompt, categories: MENTION_CATEGORIES, timeoutMs });
      return { reply: category === "addressed", category, reason: `decisions:${category}`, model: modelId };
    }
    const verdict = parseAmbientVerdict(await runClassifier({ system, prompt, modelId, timeoutMs, generate }));
    const category = MENTION_CATEGORIES.includes(verdict.category) ? verdict.category : (verdict.reply ? "addressed" : "referenced");
    return { ...verdict, category, model: modelId };
  } catch (error) {
    return { reply: true, category: "error", reason: `classifier failed: ${error.message}`, model: modelId };
  }
}
