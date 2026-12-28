/**
 * Depth-based reading model. Replaces the old "research" wording.
 *
 * Three depths, in escalation order:
 *   1. skim — title + feed summary + first ~800 chars. Cheap. Produces an
 *      interest score and a brief 1-2 sentence note. No agent_notes written.
 *   2. read — full extracted body (large safety cap). Produces summary +
 *      highlights + take (agent_notes rows) plus refined interest score.
 *   3. deep — full body (higher safety cap), deeper analytical pass. Same
 *      note shapes, longer take.
 *
 * Body caps are safety rails for pathological dumps, not "first N chars"
 * reading. Chat `read_url` already returns full content at depth=deep;
 * the pipeline used to re-slice to 12k/24k and head-summarize long posts.
 *
 * Escalation rules (used by the cron runner — direct UI/chat reads
 * always specify their own depth):
 *   - Skim pass picks items the agent has never read.
 *   - Read pass picks items skimmed with interest_score >= SKIM_TO_READ.
 *   - Deep pass picks items read with interest_score >= READ_TO_DEEP.
 *   - Watch pass (watching.ts, feeds.video_watch flag) runs last: YouTube
 *     items worth a read whose transcript was read or could not be fetched,
 *     per the subscription's watch_mode.
 *   - Read pass skips known-unreadable items: thin/empty/paywalled bodies, and
 *     bodies whose fetch failed READ_FAILURE_LIMIT times in a row.
 *
 * Direct chat request from the agent's UI defaults to deep.
 */

import { generateObject, generateText } from "ai";
import { z } from "zod";
import { getLanguageModel } from "@/lib/providers";
import { getModel, type ReasoningLevel } from "@/lib/models";
import { buildReasoningProviderOptions } from "@/lib/reasoning-options";
import {
  isLlmUsageError,
  isAuthFailure,
  nextReadingModelOnError,
  noteReadingModelSuccess,
  readingEffortsFromEnv,
  readingModelsFromEnv,
  resolveReadingModelId,
} from "./reading-models";
import { getAgent } from "@/lib/agents";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { appConfig } from "@/config/app";
import { loadAgentInterests } from "@/lib/agent-interests";
import { getDb } from "@/lib/db";
import { acquireLock, releaseLock } from "@/lib/scheduler/locks";
import {
  getFeedItem,
  ensureItemContent,
  saveNote,
  pickReadingListBatch,
  markReadingListProcessed,
  expireOldReadingList,
  addToReadingList,
  isReadingListFeedItem,
  type DbFeedItem,
} from "@/lib/feeds";
import { promoteReadToMemory } from "./memory-promote";
import { isHttpUrl } from "./security";
import { READ_FAILURE_LIMIT } from "./watch-candidates";

// ─── Constants ───

export type ReadDepth = "skim" | "read" | "deep";
export type PassDepth = ReadDepth | "watch";
export const SKIM_STRATEGIES = ["fresh", "best", "catch-up", "discovery"] as const;
export type SkimStrategy = (typeof SKIM_STRATEGIES)[number];

// Native Kimi IDs (kimi-for-coding / k3) fall back to OpenRouter equivalents on quota.
export const READING_MODELS: Record<ReadDepth, string> = readingModelsFromEnv();
// Unset = the model's default effort.
export const READING_EFFORTS: Record<ReadDepth, ReasoningLevel | undefined> = readingEffortsFromEnv();

export const SKIM_TO_READ_THRESHOLD = 6.0;
export const READ_TO_DEEP_THRESHOLD = 7.0;

// Auto-queue outbound links from high-interest read/deep passes.
// Skim is too thin to trust link picks; reading-list items never cascade.
export const AUTO_QUEUE_MIN_INTEREST = 7.0;
export const AUTO_QUEUE_MAX_LINKS = 2;
export const AUTO_QUEUE_PRIORITY = 5;

export const PASS_LIMITS = {
  skim: 30, // cheap, do a lot
  read: 5, // expensive
  deep: 2, // most expensive
  // Reading-list drain: each queued URL costs one `read` pass through the
  // normal pipeline, so keep it conservative.
  readingList: 3,
  // Video watches (YouTube only) — a paid vision-model call plus a take pass
  // each — are opt-in: callers pass a watch budget explicitly.
  watch: 0,
} as const;

// Per-source diversity caps (max items per feed per agent per cron pass).
export const PER_SOURCE_CAP = {
  skim: 5,
  read: 2,
  deep: 1,
  watch: 1,
} as const;

// ─── Schemas (LLM output) ───

// Anthropic structured output rejects min/max on number types via the
// AI SDK. Range goes in the describe text instead so the model still
// knows the scale. Strings tolerate min/max in current AI SDK builds
// but we keep ranges in describe text for consistency.
/** Clamp to 0–10 and keep one decimal place. */
const toScore = (n: number) => Math.round(Math.min(10, Math.max(0, n)) * 10) / 10;

/** Coerce "8", "8/10", "7.5 out of 10" into a clamped 0–10 score. Grok is sloppy here. */
const scoreField = (desc: string) =>
  z.preprocess((v) => {
    if (typeof v === "number" && Number.isFinite(v)) return toScore(v);
    if (typeof v === "string") {
      const m = v.trim().match(/^(\d+(?:\.\d+)?)/);
      if (m) return toScore(Number(m[1]));
    }
    return v;
  }, z.number()).describe(desc);

const DECIMAL_RULE =
  "Use one decimal place (e.g. 6.3, 7.8) and use the full range between anchors to rank items against each other; only give a whole number when the item sits exactly on an anchor.";

const SkimOutput = z.object({
  interest: scoreField(
    `Importance to you on a 0.0-10.0 scale: how relevant this is to your focus area and identity. Anchors: 0.0 = irrelevant noise, 3.0 = tangential, 5.0 = mildly relevant, 6.0 = worth a full read, 7.0 = strong pick worth a deep read, 9.0 = drop everything. ${DECIMAL_RULE}`,
  ),
  surprise: scoreField(
    `Novelty/surprise on a 0.0-10.0 scale: how unexpected the angle, claim, or content is vs. what you'd predict from this source and topic. Anchors: 0.0 = totally predictable, 5.0 = neutral, 8.0 = genuinely new info, 10.0 = paradigm-shifting. A high-importance, low-surprise piece is relevant but redundant. ${DECIMAL_RULE}`,
  ),
  brief: z
    .string()
    .describe(
      "1-2 sentences capturing what the article is about and whether it's worth reading more. First-person from your perspective. Aim for 60-280 chars.",
    ),
});

// Pass 1 of a read or deep — neutral content extraction.
const SummaryOutput = z.object({
  summary: z
    .string()
    .describe(
      "1-3 sentence neutral, third-person summary of what the article actually says. No voice, no opinion. Skip filler. ~120-600 chars.",
    ),
  highlights: z
    .array(
      z.object({
        text: z
          .string()
          .describe(
            "The pull quote or paraphrased standout passage. One atomic point, 30-400 chars. When possible, lift the verbatim wording from the article so it can be located inline.",
          ),
        category: z
          .preprocess(
            (v) => {
              const s = String(v || "insight").toLowerCase().trim();
              if (s === "quote" || s === "insight" || s === "action" || s === "question") return s;
              return "insight";
            },
            z.enum(["quote", "insight", "action", "question"]),
          )
          .describe(
            "What kind of highlight this is. Pick the single best fit — don't force variety. " +
              "quote: a direct verbatim pull quote worth keeping as-is. " +
              "insight: a paraphrased mental model, framework, or non-obvious idea worth remembering. " +
              "action: a concrete actionable takeaway the reader could apply. " +
              "question: an open question or thread worth investigating further.",
          ),
      }),
    )
    .describe(
      "1-5 short highlights worth keeping. Tag each with the most accurate category.",
    ),
  further_reading: z
    .array(
      z.object({
        url: z
          .string()
          .describe(
            "Full http(s) URL that actually appears in the article body (not invented). Prefer primary sources, papers, deep dives.",
          ),
        why: z
          .string()
          .describe(
            "One sentence on why this linked piece is worth a follow-up read (~40-180 chars).",
          ),
      }),
    )
    .default([])
    .describe(
      "0-3 outbound links FROM THIS ARTICLE worth queuing for later reading. Only real URLs present in the body. Skip nav, share buttons, author bios, tag pages, same-article anchors, and soft promotional CTAs. Empty array if nothing is worth a dedicated follow-up.",
    ),
});

// Memories are written for keyword recall: a future semantic search must be
// able to find them from the names/numbers/phrases in the content itself.
export const memoriesField = z
  .array(z.string())
  .describe(
    "0-3 atomic facts or insights from this article worth remembering long-term — things you'd want to recall months from now. Each one self-contained (~100-300 chars), naming the specific people, projects, products, numbers, or techniques involved so keyword search can find it. Empty array if nothing is durable.",
  );

export const refinedScores = {
  interest: scoreField(
    `Refined importance to you, 0.0-10.0, now that you've read the full body — how relevant this is to your identity and interests. Same anchors as the skim: 5.0 = mildly relevant, 6.0 = worth a full read, 7.0 = worth a deep read, 9.0 = drop everything. ${DECIMAL_RULE}`,
  ),
  surprise: scoreField(
    `Refined surprise, 0.0-10.0, now that you've read the full body — how novel the content is vs. what you'd expect. ${DECIMAL_RULE}`,
  ),
};

// Pass 2 — agent's POV take + refined scores, built on top of the summary.
const TakeOutput = z.object({
  ...refinedScores,
  take: z
    .string()
    .describe(
      "Your own analytical take in your voice: how this relates to your focus area, what's notable, what action or follow-up it prompts. ~120-600 chars.",
    ),
  memories: memoriesField,
});

const DeepTakeOutput = z.object({
  ...refinedScores,
  take: z
    .string()
    .describe("Same as the standard take — concise version. ~120-600 chars."),
  longform_take: z
    .string()
    .describe(
      "Longer analytical take that connects this article to other ideas, prior reading, and concrete follow-up. Reflective, not just descriptive. ~400-1500 chars.",
    ),
  memories: memoriesField,
});

// ─── Helpers ───

/**
 * Structured generation with two fallbacks:
 *   1. Model chain: a quota/429 (or a dedicated skim model failing) moves down the
 *      reading-model chain (skim → standard → OpenRouter Kimi), skipping exhausted models.
 *   2. generateObject json_schema miss → plain text JSON + Zod parse (Grok/OR).
 *
 * Don't run the JSON-text retry on a usage-limited or misconfigured model — that's just a
 * second failing request.
 */
export async function generateStructured<T>(args: GenerateStructuredArgs<T>): Promise<T> {
  return (await generateStructuredWithModel(args)).object;
}

type GenerateStructuredArgs<T> = {
  modelId: string;
  schema: z.ZodType<T>;
  system: string;
  prompt: string;
  effort?: ReasoningLevel;
  abortSignal?: AbortSignal;
};

/** generateStructured plus the id of the model that actually answered. */
export async function generateStructuredWithModel<T>(
  args: GenerateStructuredArgs<T>,
): Promise<{ object: T; modelId: string }> {
  const primaryId = args.modelId;
  let modelId = resolveReadingModelId(primaryId);
  for (;;) {
    try {
      const object = await generateStructuredOnModel(modelId, args);
      noteReadingModelSuccess(modelId);
      return { object, modelId };
    } catch (err) {
      if (args.abortSignal?.aborted) throw err;
      const fallbackId = nextReadingModelOnError(primaryId, modelId, err);
      if (!fallbackId) throw err;
      console.warn(`[reading] ${modelId} failed — falling back to ${fallbackId}`);
      modelId = fallbackId;
    }
  }
}

async function generateStructuredOnModel<T>(
  modelId: string,
  args: {
    schema: z.ZodType<T>;
    system: string;
    prompt: string;
    effort?: ReasoningLevel;
    abortSignal?: AbortSignal;
  },
): Promise<T> {
  const model = await getLanguageModel(modelId);
  const providerOptions = buildReasoningProviderOptions(getModel(modelId), args.effort);
  const repairText = async ({ text }: { text: string }) => {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    const raw = (fenced?.[1] || text).trim();
    const i = raw.indexOf("{");
    const j = raw.lastIndexOf("}");
    if (i >= 0 && j > i) return raw.slice(i, j + 1);
    return raw;
  };

  try {
    const res = await generateObject({
      model,
      schema: args.schema,
      system: args.system,
      prompt: args.prompt,
      experimental_repairText: repairText,
      providerOptions,
      abortSignal: args.abortSignal,
    });
    return res.object as T;
  } catch (err) {
    if (isLlmUsageError(err) || isAuthFailure(err) || args.abortSignal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[reading] generateObject failed (${msg.slice(0, 120)}) — JSON text fallback`,
    );
    const res = await generateText({
      model,
      system:
        args.system +
        "\n\nRespond with ONLY a single valid JSON object. No markdown fences, no commentary, no trailing text.\n" +
        "Required keys depend on the task. For read-summary: summary (string), highlights (array of {text, category}).\n" +
        "For take: interest (0.0-10.0, one decimal), surprise (0.0-10.0, one decimal), take (string), memories (array of strings, may be empty).\n" +
        "For skim: interest (0.0-10.0, one decimal), surprise (0.0-10.0, one decimal), brief (string).",
      prompt: args.prompt + "\n\nReturn ONLY the JSON object now.",
      providerOptions,
      abortSignal: args.abortSignal,
    });
    const repaired = await repairText({ text: res.text || "" });
    let parsed: unknown;
    try {
      parsed = JSON.parse(repaired);
    } catch (parseErr) {
      throw new Error(
        `JSON fallback parse failed after generateObject error (${msg.slice(0, 80)}): ${parseErr instanceof Error ? parseErr.message : String(parseErr)}. Raw: ${repaired.slice(0, 280)}`,
      );
    }
    parsed = normalizeStructuredPayload(parsed);
    try {
      return args.schema.parse(parsed);
    } catch (zodErr) {
      console.warn(
        `[reading] JSON fallback zod failed. raw=${repaired.slice(0, 400)} normalized=${JSON.stringify(parsed).slice(0, 400)}`,
      );
      throw zodErr;
    }
  }
}

/** Unwrap + alias common Grok/OpenRouter shape drift before Zod. */
function normalizeStructuredPayload(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  let o = { ...(parsed as Record<string, unknown>) };
  for (const wrap of ["result", "data", "output", "response", "object"]) {
    if (o[wrap] && typeof o[wrap] === "object" && !Array.isArray(o[wrap])) {
      o = { ...o, ...(o[wrap] as Record<string, unknown>) };
    }
  }
  // score aliases
  if (o.interest == null) {
    o.interest =
      o.interest_score ?? o.importance ?? o.score ?? o.relevance ?? o.rating;
  }
  if (o.surprise == null) {
    o.surprise = o.surprise_score ?? o.novelty ?? o.unexpectedness;
  }
  if (o.summary == null) {
    o.summary = o.overview ?? o.description ?? o.abstract;
  }
  if (o.brief == null) {
    o.brief = o.blurb ?? o.summary_brief ?? o.tldr;
  }
  if (o.take == null) {
    o.take = o.analysis ?? o.opinion ?? o.reaction ?? o.commentary;
  }
  if (o.highlights == null) {
    o.highlights = o.quotes ?? o.key_points ?? o.bullets ?? o.passages;
  }
  if (typeof o.highlights === "string") {
    o.highlights = [{ text: o.highlights, category: "insight" }];
  }
  if (Array.isArray(o.highlights)) {
    o.highlights = o.highlights.map((h) => {
      if (typeof h === "string") return { text: h, category: "insight" };
      if (h && typeof h === "object") {
        const hh = h as Record<string, unknown>;
        return {
          text: hh.text ?? hh.quote ?? hh.content ?? hh.point ?? "",
          category: hh.category ?? hh.type ?? "insight",
        };
      }
      return { text: String(h ?? ""), category: "insight" };
    });
  }
  if (!Array.isArray(o.highlights)) o.highlights = [];
  if (o.memories == null) o.memories = [];
  if (typeof o.memories === "string") o.memories = [o.memories];
  if (o.further_reading == null) {
    o.further_reading =
      o.furtherReading ?? o.related_links ?? o.outbound_links ?? o.follow_ups ?? [];
  }
  if (!Array.isArray(o.further_reading)) o.further_reading = [];
  o.further_reading = (o.further_reading as unknown[])
    .map((entry) => {
      if (typeof entry === "string") return { url: entry, why: "Linked from article" };
      if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        return {
          url: String(e.url ?? e.href ?? e.link ?? "").trim(),
          why: String(e.why ?? e.reason ?? e.note ?? "Linked from high-interest article").trim(),
        };
      }
      return null;
    })
    .filter((e): e is { url: string; why: string } => Boolean(e && e.url));
  // Defaults so a half-filled object still validates
  if (o.interest == null) o.interest = 5;
  if (o.surprise == null) o.surprise = 5;
  if (o.summary == null) o.summary = "";
  if (o.brief == null) o.brief = "";
  if (o.take == null) o.take = "";
  return o;
}

/** Queue high-value outbound links from a successful read/deep. Never throws. */
function autoQueueFurtherReading(args: {
  agentSlug: string;
  item: DbFeedItem;
  interest: number;
  links: Array<{ url: string; why: string }>;
}): { attempted: number; queued: number; skipped: number } {
  const empty = { attempted: 0, queued: 0, skipped: 0 };
  if (args.interest < AUTO_QUEUE_MIN_INTEREST) return empty;
  if (!args.links?.length) return empty;
  // Don't cascade: a reading-list drain must not re-seed the queue from its own body links.
  if (isReadingListFeedItem(args.item.id)) return empty;

  const sourceTitle = (args.item.title || args.item.url || "article").slice(0, 120);
  let attempted = 0;
  let queued = 0;
  let skipped = 0;

  for (const link of args.links) {
    if (queued >= AUTO_QUEUE_MAX_LINKS) break;
    const url = String(link.url || "").trim();
    if (!url || !isHttpUrl(url)) {
      skipped += 1;
      continue;
    }
    // Same-page / same-URL noise
    if (url === args.item.url || url.replace(/#.*$/, "") === (args.item.url || "").replace(/#.*$/, "")) {
      skipped += 1;
      continue;
    }
    attempted += 1;
    try {
      const result = addToReadingList({
        agentSlug: args.agentSlug,
        url,
        why: (link.why || `Linked from high-interest read (★${args.interest.toFixed(1)})`).slice(0, 280),
        source: sourceTitle,
        priority: AUTO_QUEUE_PRIORITY,
      });
      if (result.ok && !result.alreadyQueued) queued += 1;
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }

  if (queued > 0) {
    console.log(
      `[reading] ${args.agentSlug} auto-queued ${queued} link(s) from item ${args.item.id} (interest ${args.interest})`,
    );
  }
  return { attempted, queued, skipped };
}

const READING_CONTEXT_MAX_CHARS = 12_000;

export type AgentReadingContext = {
  agentName: string;
  identity: string;
  soul: string;
  /** INTERESTS.md — the agent's own interest map (refreshed from reading history). */
  interests: string;
  /** READING.md — optional, hand-maintained: who else the agent reads for and how to weigh it. */
  readingBrief: string;
};

function readContextFile(dir: string, name: string): string {
  const path = join(dir, name);
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf-8").trim().slice(0, READING_CONTEXT_MAX_CHARS);
}

export function loadAgentReadingContext(agentSlug: string, agentName: string): AgentReadingContext {
  const dir = join(appConfig.paths.dataDir, "context", "agents", agentSlug);
  return {
    agentName,
    identity: readContextFile(dir, "identity.md"),
    soul: readContextFile(dir, "soul.md"),
    interests: loadAgentInterests(agentSlug)?.trim().slice(0, READING_CONTEXT_MAX_CHARS) ?? "",
    readingBrief: readContextFile(dir, "READING.md"),
  };
}

export function baseSystem(ctx: AgentReadingContext): string {
  const sections = [
    `You are ${ctx.agentName}.`,
    `Your identity:\n${ctx.identity}`,
    `Your soul:\n${ctx.soul}`,
  ];
  if (ctx.interests) {
    sections.push(`Your interests (your own map of what pulls your attention):\n${ctx.interests}`);
  }
  if (ctx.readingBrief) {
    sections.push(`Reading brief (secondary to your own identity and interests):\n${ctx.readingBrief}`);
  }
  sections.push("Read with intent. Scores and notes should sound like you. Stay terse — no filler.");
  return sections.join("\n\n");
}

function recordReadRow(args: {
  agentSlug: string;
  feedItemId: number;
  depth: ReadDepth;
  interest: number;
  surprise: number | null;
  brief: string;
  model: string | null;
}): number {
  const db = getDb();
  const r = db
    .prepare(
      `INSERT INTO agent_reads (agent_slug, feed_item_id, read_mode, interest_score, surprise_score, brief, model)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(args.agentSlug, args.feedItemId, args.depth, args.interest, args.surprise, args.brief, args.model);

  // Advance the agent_feed_state pointer (read = "seen").
  const feed = db
    .prepare("SELECT feed_id FROM feed_items WHERE id = ?")
    .get(args.feedItemId) as { feed_id: number } | undefined;
  if (feed) {
    db.prepare(
      `INSERT INTO agent_feed_state (agent_slug, feed_id, last_seen_item_id, last_run_at, items_processed)
       VALUES (?, ?, ?, datetime('now'), 1)
       ON CONFLICT(agent_slug, feed_id) DO UPDATE SET
         last_seen_item_id = CASE
           WHEN agent_feed_state.last_seen_item_id IS NULL OR ? > agent_feed_state.last_seen_item_id
             THEN ? ELSE agent_feed_state.last_seen_item_id END,
         last_run_at = datetime('now'),
         items_processed = agent_feed_state.items_processed + 1`,
    ).run(
      args.agentSlug,
      feed.feed_id,
      args.feedItemId,
      args.feedItemId,
      args.feedItemId,
    );
  }
  return Number(r.lastInsertRowid);
}

// ─── Public: process one item at the requested depth ───

export type ProcessResult = {
  itemId: number;
  depth: PassDepth;
  status: "ok" | "skipped" | "error";
  interest?: number;
  readId?: number;
  noteIds?: number[];
  error?: string;
};

export async function processItem(args: {
  agentSlug: string;
  itemId: number;
  depth: ReadDepth;
  force?: boolean;
}): Promise<ProcessResult> {
  const { agentSlug, itemId, depth, force } = args;
  const agent = getAgent(agentSlug);
  if (!agent) {
    return { itemId, depth, status: "error", error: `Unknown agent: ${agentSlug}` };
  }
  const item = getFeedItem(itemId);
  if (!item) {
    return { itemId, depth, status: "error", error: `Unknown item: ${itemId}` };
  }
  const context = loadAgentReadingContext(agentSlug, agent.name);

  try {
    if (depth === "skim") return await runSkim({ agentSlug, context, item, force });
    if (depth === "read") return await runRead({ agentSlug, context, item, deep: false, force });
    return await runRead({ agentSlug, context, item, deep: true, force });
  } catch (e) {
    return {
      itemId,
      depth,
      status: "error",
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// Short-summary feeds (Needle Drop, many news aggregators) only give a
// one-line description in their RSS. When that's the case we eagerly
// fetch the full article via read_url so the skim has something to score
// against.
const SHORT_SUMMARY_THRESHOLD = 500;

async function runSkim(args: {
  agentSlug: string;
  context: AgentReadingContext;
  item: DbFeedItem;
  force?: boolean;
}): Promise<ProcessResult> {
  const { agentSlug, context, item, force } = args;

  // If the feed summary is too short to skim meaningfully and we don't
  // have a cached body yet (or force is set), fetch the full article now.
  // Failures here are non-fatal — skim falls back to whatever we have.
  const feedSummaryClean = item.summary ? stripHtml(item.summary) : "";
  const shouldFetch =
    force ||
    (!item.content_text && feedSummaryClean.length < SHORT_SUMMARY_THRESHOLD);
  if (shouldFetch && item.url) {
    try {
      await ensureItemContent(item.id, { force });
    } catch {
      /* fall through with what we've got */
    }
  }
  const refreshed = item.content_text && !force ? item : getFeedItem(item.id) || item;

  const skimText = [
    refreshed.title ? `Title: ${refreshed.title}` : "",
    refreshed.author ? `By: ${refreshed.author}` : "",
    refreshed.url ? `URL: ${refreshed.url}` : "",
    feedSummaryClean ? `Feed summary: ${feedSummaryClean.slice(0, 1200)}` : "",
    refreshed.content_text ? `Article preview: ${refreshed.content_text.slice(0, 1500)}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const { object, modelId: servedBy } = await generateStructuredWithModel({
    modelId: READING_MODELS.skim,
    effort: READING_EFFORTS.skim,
    schema: SkimOutput,
    system: baseSystem(context),
    prompt: `You're skimming an article — title, feed summary, and possibly the first chunk of the article body. Score how interesting it looks (0.0-10.0, one decimal place) and give a 1-2 sentence brief from your perspective.\n\n${skimText}`,
  });

  const readId = recordReadRow({
    agentSlug,
    feedItemId: item.id,
    depth: "skim",
    interest: object.interest,
    surprise: object.surprise,
    brief: object.brief,
    model: servedBy,
  });
  return {
    itemId: item.id,
    depth: "skim",
    status: "ok",
    interest: object.interest,
    readId,
  };
}

/**
 * Two-pass read:
 *   Pass 1 (Summary) — neutral, no agent voice. Produces summary and
 *     highlights.
 *   Pass 2 (Take)    — agent's POV built on top of the summary + body +
 *     reading context, plus the refined interest/surprise scores.
 *     Read = concise take; deep = concise take + longform take.
 *
 * The two-pass split keeps the summary neutral and the take in the
 * agent's voice.
 */
async function runRead(args: {
  agentSlug: string;
  context: AgentReadingContext;
  item: DbFeedItem;
  deep: boolean;
  force?: boolean;
}): Promise<ProcessResult> {
  const { agentSlug, context, item, deep, force } = args;
  const content = await ensureItemContent(item.id, { force });
  if (content.paywalled) {
    return {
      itemId: item.id,
      depth: deep ? "deep" : "read",
      status: "skipped",
      error: `Paywalled: ${content.reason || "subscriber-only content"}`,
    };
  }
  if (content.quality === "empty" || !content.body) {
    return {
      itemId: item.id,
      depth: deep ? "deep" : "read",
      status: "skipped",
      error: "No extractable body",
    };
  }
  if (content.quality === "thin") {
    return {
      itemId: item.id,
      depth: deep ? "deep" : "read",
      status: "skipped",
      error: `Thin content: ${content.reason || "below quality threshold"}`,
    };
  }

  const modelId = READING_MODELS[deep ? "deep" : "read"];
  const effort = READING_EFFORTS[deep ? "deep" : "read"];
  // Safety caps only — normal long-form essays must fit entirely. The old
  // 12k/24k slice made "read" mean "first screenful" and produced summaries
  // of the introduction alone (see Adnan Khan cache-poisoning ~37k body).
  const BODY_CAP = deep ? 150_000 : 80_000;
  const bodyForPrompt =
    content.body.length > BODY_CAP
      ? `${content.body.slice(0, BODY_CAP)}

... (body truncated at ${BODY_CAP} chars for model context safety; full article is ${content.body.length} chars) ...`
      : content.body;
  const articleHeader = `Article: ${content.title || item.title || "Untitled"}${item.author ? `\nBy: ${item.author}` : ""}\nURL: ${item.url}`;
  if (content.body.length > BODY_CAP) {
    console.warn(
      `[reading] ${agentSlug} ${deep ? "deep" : "read"} item ${item.id}: body ${content.body.length} chars exceeds cap ${BODY_CAP}`,
    );
  }

  // ── Pass 1: Summary + highlights. Neutral voice. ──
  const summaryObj = await generateStructured({
    modelId,
    effort,
    schema: SummaryOutput,
    system:
      "You are an editorial assistant producing neutral, third-person summaries. No opinion, no first-person voice, no editorializing — just what the article says.",
    prompt: `${articleHeader}\n\n---\n\n${bodyForPrompt}\n\nProduce a neutral summary and the standout passages worth keeping.`,
  });

  // ── Pass 2: Agent's take + refined scores (in voice). Uses the summary as scaffolding. ──
  const takeSystem = baseSystem(context) + (deep
    ? "\n\nThis is a deep read. Connect this to other ideas, prior reading, and concrete follow-up. Write a longer reflective take in your voice."
    : "\n\nWrite a take in your voice. Concise — first-person, focused on what this means to you and your focus area.");

  const takePrompt = `${articleHeader}

Neutral summary (already produced):
${summaryObj.summary}

Highlights worth keeping:
${summaryObj.highlights.map((h) => `- [${h.category}] ${h.text}`).join("\n")}

Full article body:
${bodyForPrompt}

Now write ${deep ? "your take AND a longform take" : "your take"} from your perspective, and give your refined interest and surprise scores (0.0-10.0, one decimal place).`;

  // The take pass produces the row's scores, so its model is the one recorded.
  const { object: takeObjRaw, modelId: servedBy } = await generateStructuredWithModel({
    modelId,
    effort,
    schema: deep ? DeepTakeOutput : TakeOutput,
    system: takeSystem,
    prompt: takePrompt,
  });

  const depthName: ReadDepth = deep ? "deep" : "read";

  const summaryNote = saveNote({
    agentSlug,
    feedItemId: item.id,
    type: "summary",
    content: summaryObj.summary,
    metadata: { depth: depthName },
  });
  const highlightNotes = summaryObj.highlights.map((h, i) =>
    saveNote({
      agentSlug,
      feedItemId: item.id,
      type: "highlight",
      content: h.text,
      metadata: { index: i, depth: depthName, category: h.category },
    }),
  );
  const takeObj = takeObjRaw as {
    interest: number;
    surprise: number;
    take: string;
    longform_take?: string;
    memories?: string[];
  };
  const takeContent = deep && takeObj.longform_take
    ? `${takeObj.take}\n\n${takeObj.longform_take}`
    : takeObj.take;
  const durableMemories = Array.isArray(takeObj.memories)
    ? takeObj.memories.map((m) => String(m || "").trim()).filter(Boolean).slice(0, 3)
    : [];
  const takeNote = saveNote({
    agentSlug,
    feedItemId: item.id,
    type: "take",
    content: takeContent,
    metadata: { depth: depthName, longform: deep, memories: durableMemories },
  });

  const readId = recordReadRow({
    agentSlug,
    feedItemId: item.id,
    depth: depthName,
    interest: takeObj.interest,
    surprise: takeObj.surprise,
    brief: (takeObj.take || "").slice(0, 240),
    model: servedBy,
  });

  // Promote highlights + take + pass-2 durable atoms into AutoMem. Summary is
  // intentionally not promoted (reader-UI only). Safe by construction — never
  // throws — but guard anyway so a memory hiccup can't sink the read.
  try {
    const promoted = await promoteReadToMemory({
      agentSlug,
      item,
      depth: depthName,
      interest: takeObj.interest,
      highlights: summaryObj.highlights,
      take: takeObj.take || "",
      memories: durableMemories,
    });
    if (promoted.stored || promoted.superseded) {
      console.log(
        `[reading] ${agentSlug} ${depthName} item ${item.id}: promoted ${promoted.stored} memory(ies)` +
          (promoted.superseded ? `, superseded ${promoted.superseded}` : ""),
      );
    }
  } catch (e) {
    console.error(
      `[reading] memory promotion failed for ${agentSlug} item ${item.id}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  // High-interest read/deep → queue a couple of real outbound links for later.
  // Failures are non-fatal (cap full, bad URL, cascade guard).
  try {
    autoQueueFurtherReading({
      agentSlug,
      item,
      interest: takeObj.interest,
      links: summaryObj.further_reading ?? [],
    });
  } catch (e) {
    console.error(
      `[reading] auto-queue failed for ${agentSlug} item ${item.id}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  return {
    itemId: item.id,
    depth: depthName,
    status: "ok",
    interest: takeObj.interest,
    readId,
    noteIds: [summaryNote.id, ...highlightNotes.map((n) => n.id), takeNote.id],
  };
}

function stripHtml(s: string): string {
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// ─── Pass orchestration (used by cron runner) ───

export type PassResult = {
  depth: PassDepth;
  itemsConsidered: number;
  itemsProcessed: number;
  itemsErrored: number;
  results: ProcessResult[];
};

/**
 * Pick items to skim for an agent: items in subscribed feeds that the agent
 * has not skimmed/read/deep before. Bounded by overall pass limit and
 * per-source diversity cap.
 */
function pickSkimCandidates(
  agentSlug: string,
  limit: number,
  strategy: SkimStrategy,
): DbFeedItem[] {
  const db = getDb();
  const order =
    strategy === "catch-up"
      ? "fi.published_at ASC NULLS LAST, fi.id ASC"
      : "fi.published_at DESC NULLS LAST, fi.id DESC";
  const sql =
    strategy === "fresh"
      ? `WITH ranked AS (
           SELECT fi.*,
                  ROW_NUMBER() OVER (
                    PARTITION BY fi.feed_id
                    ORDER BY fi.published_at DESC NULLS LAST, fi.id DESC
                  ) AS source_rank
             FROM feed_items fi
             JOIN agent_feeds af ON af.feed_id = fi.feed_id
            WHERE af.agent_slug = ?
              AND af.enabled = 1
              AND af.mode = 'read'
              AND NOT EXISTS (
                SELECT 1 FROM agent_reads ar
                 WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id
              )
         )
         SELECT * FROM ranked
          WHERE source_rank = 1
          ORDER BY published_at DESC NULLS LAST, id DESC
          LIMIT ?`
      : `SELECT fi.*
           FROM feed_items fi
           JOIN agent_feeds af ON af.feed_id = fi.feed_id
          WHERE af.agent_slug = ?
            AND af.enabled = 1
            AND af.mode = 'read'
            AND NOT EXISTS (
              SELECT 1 FROM agent_reads ar
               WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id
            )
          ORDER BY ${order}
          LIMIT ?`;
  const rows = db.prepare(sql).all(agentSlug, agentSlug, limit * 3) as DbFeedItem[];

  if (strategy === "catch-up") {
    return applySourceCap(rows, PER_SOURCE_CAP.skim, limit);
  }

  const stats = db
    .prepare(
      `WITH total_daily AS (
         SELECT COUNT(*) AS total
           FROM agent_reads
          WHERE agent_slug = ?
            AND read_at >= datetime('now', '-24 hours')
       )
       SELECT af.feed_id,
              COALESCE(af.priority, 5) AS priority,
              af.favorite,
              COALESCE(AVG(ar.interest_score), 5) AS avg_interest,
              COALESCE(AVG(ar.surprise_score), 5) AS avg_surprise,
              COALESCE(SUM(CASE
                WHEN ar.read_at >= datetime('now', '-24 hours') THEN 1 ELSE 0
              END), 0) AS reads_24h,
              total_daily.total AS total_daily
         FROM agent_feeds af
         CROSS JOIN total_daily
         LEFT JOIN feed_items fi ON fi.feed_id = af.feed_id
         LEFT JOIN agent_reads ar
           ON ar.feed_item_id = fi.id
          AND ar.agent_slug = af.agent_slug
          AND ar.read_at >= datetime('now', '-30 days')
        WHERE af.agent_slug = ?
          AND af.enabled = 1
          AND af.mode = 'read'
        GROUP BY af.feed_id, af.priority, af.favorite, total_daily.total`,
    )
    .all(agentSlug, agentSlug) as Array<{
    feed_id: number;
    priority: number;
    favorite: number;
    avg_interest: number;
    avg_surprise: number;
    reads_24h: number;
    total_daily: number;
  }>;
  const effectiveWeights = new Map<number, number>();
  for (const stat of stats) {
    const sourceCap = Math.max(2, Math.floor(stat.total_daily * 0.03));
    const surpriseFactor = 0.5 + (stat.avg_surprise / 10) * 0.7;
    const baseWeight =
      stat.priority * 0.5 + stat.avg_interest * 0.3 + stat.avg_surprise * 0.2;
    const fatigueFactor = Math.max(0.1, 1 - stat.reads_24h / sourceCap);
    effectiveWeights.set(
      stat.feed_id,
      baseWeight * (stat.favorite ? 1.5 : 1) * fatigueFactor * surpriseFactor,
    );
  }
  const weightFor = (row: DbFeedItem) => effectiveWeights.get(row.feed_id) ?? 3;

  if (strategy === "best") {
    rows.sort(
      (a, b) =>
        weightFor(b) * (0.7 + Math.random() * 0.6) -
        weightFor(a) * (0.7 + Math.random() * 0.6),
    );
  } else if (strategy === "discovery") {
    const keywords = extractInterestKeywords(loadAgentInterests(agentSlug));
    const discoveryWeight = (row: DbFeedItem) => {
      const title = (row.title || "").toLowerCase();
      const matches = keywords.filter((keyword) => title.includes(keyword)).length;
      return weightFor(row) + Math.min(1.5 * matches, 8);
    };
    rows.sort((a, b) => discoveryWeight(b) - discoveryWeight(a));
  } else {
    rows.sort((a, b) => weightFor(b) - weightFor(a));
  }
  return applySourceCap(rows, PER_SOURCE_CAP.skim, limit);
}

function extractInterestKeywords(interests: string | null): string[] {
  if (!interests) return [];
  const keywords: string[] = [];
  for (const line of interests.split("\n")) {
    if (
      line.startsWith("#") ||
      line.startsWith("Last updated") ||
      line.startsWith("Updated by") ||
      line.startsWith("Changes:") ||
      line.trim() === ""
    ) {
      continue;
    }
    keywords.push(
      ...line
        .replace(/^[-*]\s*/, "")
        .replace(/\*\*/g, "")
        .split(/[\s\p{P}]+/u)
        .filter((word) => word.length > 3)
        .map((word) => word.toLowerCase()),
    );
  }
  const stopWords = new Set([
    "with", "from", "this", "that", "have", "been", "into", "more", "than", "when",
    "also", "over", "such", "based", "ready", "about", "some", "like", "other", "first",
    "class", "complete", "pending", "working", "moved", "across",
  ]);
  return [...new Set(keywords)].filter((word) => !stopWords.has(word));
}

/**
 * Items the agent skimmed with interest >= threshold but has not yet read.
 */
function pickReadCandidates(agentSlug: string, limit: number): DbFeedItem[] {
  const rows = getDb()
    .prepare(
      `SELECT fi.*, (
                SELECT MAX(interest_score) FROM agent_reads ar
                 WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id AND ar.read_mode = 'skim'
              ) AS skim_interest
         FROM feed_items fi
         JOIN agent_feeds af ON af.feed_id = fi.feed_id
        WHERE af.agent_slug = ?
          AND af.enabled = 1
          AND af.mode = 'read'
          -- Known-unreadable items would block the top slot every cycle.
          AND COALESCE(fi.content_quality, '') NOT IN ('thin', 'empty', 'paywalled')
          AND COALESCE(fi.content_failures, 0) < ?
          AND EXISTS (
            SELECT 1 FROM agent_reads ar
             WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id AND ar.read_mode = 'skim'
          )
          AND NOT EXISTS (
            SELECT 1 FROM agent_reads ar
             WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id AND ar.read_mode IN ('read', 'deep')
          )
          AND NOT EXISTS (
            SELECT 1 FROM agent_watches aw
             WHERE aw.agent_slug = af.agent_slug AND aw.feed_item_id = fi.id AND aw.status = 'ok'
          )
        ORDER BY skim_interest DESC, fi.published_at DESC NULLS LAST
        LIMIT ?`,
    )
    .all(agentSlug, agentSlug, READ_FAILURE_LIMIT, agentSlug, agentSlug, limit * 3) as Array<
    DbFeedItem & { skim_interest: number | null }
  >;
  const filtered = rows.filter(
    (r) => (r.skim_interest ?? 0) >= SKIM_TO_READ_THRESHOLD,
  );
  return applySourceCap(filtered, PER_SOURCE_CAP.read, limit);
}

/**
 * Items the agent read with interest >= threshold but has not yet deep-read.
 */
function pickDeepCandidates(agentSlug: string, limit: number): DbFeedItem[] {
  const rows = getDb()
    .prepare(
      `SELECT fi.*, (
                SELECT MAX(interest_score) FROM agent_reads ar
                 WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id AND ar.read_mode = 'read'
              ) AS read_interest
         FROM feed_items fi
         JOIN agent_feeds af ON af.feed_id = fi.feed_id
        WHERE af.agent_slug = ?
          AND af.enabled = 1
          AND af.mode = 'read'
          -- Known-unreadable items would block the top slot every cycle.
          AND COALESCE(fi.content_quality, '') NOT IN ('thin', 'empty', 'paywalled')
          AND EXISTS (
            SELECT 1 FROM agent_reads ar
             WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id AND ar.read_mode = 'read'
          )
          AND NOT EXISTS (
            SELECT 1 FROM agent_reads ar
             WHERE ar.agent_slug = ? AND ar.feed_item_id = fi.id AND ar.read_mode = 'deep'
          )
        ORDER BY read_interest DESC, fi.published_at DESC NULLS LAST
        LIMIT ?`,
    )
    .all(agentSlug, agentSlug, agentSlug, agentSlug, limit * 3) as Array<
    DbFeedItem & { read_interest: number | null }
  >;
  const filtered = rows.filter(
    (r) => (r.read_interest ?? 0) >= READ_TO_DEEP_THRESHOLD,
  );
  return applySourceCap(filtered, PER_SOURCE_CAP.deep, limit);
}

function applySourceCap<T extends { feed_id: number }>(
  rows: T[],
  perSource: number,
  totalLimit: number,
): T[] {
  const perSourceCount = new Map<number, number>();
  const out: T[] = [];
  for (const r of rows) {
    if (out.length >= totalLimit) break;
    const c = perSourceCount.get(r.feed_id) || 0;
    if (c >= perSource) continue;
    perSourceCount.set(r.feed_id, c + 1);
    out.push(r);
  }
  return out;
}

async function runPass(
  agentSlug: string,
  depth: ReadDepth,
  limit: number,
  skimStrategy: SkimStrategy,
): Promise<PassResult> {
  let candidates: DbFeedItem[];
  if (depth === "skim") {
    candidates = pickSkimCandidates(agentSlug, limit, skimStrategy);
  }
  else if (depth === "read") candidates = pickReadCandidates(agentSlug, limit);
  else candidates = pickDeepCandidates(agentSlug, limit);

  const results: ProcessResult[] = [];
  for (const item of candidates) {
    results.push(await processItem({ agentSlug, itemId: item.id, depth }));
  }
  return {
    depth,
    itemsConsidered: candidates.length,
    itemsProcessed: results.filter((r) => r.status === "ok").length,
    itemsErrored: results.filter((r) => r.status === "error").length,
    results,
  };
}

export type AgentRunResult = {
  agentSlug: string;
  passes: PassResult[];
  skipped?: "locked";
};

export async function runForAgent(args: {
  agentSlug: string;
  skimStrategy?: SkimStrategy;
  skim?: number;
  read?: number;
  deep?: number;
  readingList?: number;
  watch?: number;
  signal?: AbortSignal;
}): Promise<AgentRunResult> {
  const agent = getAgent(args.agentSlug);
  if (!agent) throw new Error(`Unknown agent: ${args.agentSlug}`);
  if (!agent.active) throw new Error(`Agent is inactive: ${args.agentSlug}`);
  if (!agent.feeds_enabled) {
    throw new Error(
      `Agent ${args.agentSlug} does not have feeds enabled (set "feeds: enabled" in identity.md frontmatter)`,
    );
  }
  const passes: PassResult[] = [];
  const skimStrategy = args.skimStrategy ?? "fresh";
  passes.push(
    await runPass(args.agentSlug, "skim", args.skim ?? PASS_LIMITS.skim, skimStrategy),
  );
  passes.push(
    await runPass(args.agentSlug, "read", args.read ?? PASS_LIMITS.read, skimStrategy),
  );
  passes.push(
    await runPass(args.agentSlug, "deep", args.deep ?? PASS_LIMITS.deep, skimStrategy),
  );
  passes.push(
    await runReadingListPass(
      args.agentSlug,
      args.readingList ?? PASS_LIMITS.readingList,
    ),
  );
  // Second pass after reading: watch YouTube items the transcript can't cover.
  const { videoWatchEnabled } = await import("./watch-flag");
  if (videoWatchEnabled()) {
    const { runWatchPass } = await import("./watching");
    passes.push(
      await runWatchPass({
        agentSlug: args.agentSlug,
        limit: args.watch ?? PASS_LIMITS.watch,
        signal: args.signal,
      }),
    );
  }
  return { agentSlug: args.agentSlug, passes };
}

/**
 * Drain the agent's reading list. Each queued URL has an attached
 * feed_items row (created at add-time, see addToReadingList in lib/feeds.ts),
 * so processing flows through the normal read pipeline. We treat reading-list
 * picks as "read" depth — they were intentionally queued, so the agent
 * wanted more than a skim. Direct chat reads can still escalate to deep.
 */
async function runReadingListPass(
  agentSlug: string,
  limit: number,
): Promise<PassResult> {
  if (limit <= 0) {
    return { depth: "read", itemsConsidered: 0, itemsProcessed: 0, itemsErrored: 0, results: [] };
  }
  const batch = pickReadingListBatch({ agentSlug, limit });
  const results: ProcessResult[] = [];
  for (const row of batch) {
    if (row.feed_item_id == null) {
      markReadingListProcessed({
        id: row.id,
        status: "skipped",
        skipReason: "missing feed_item linkage",
      });
      continue;
    }
    const result = await processItem({
      agentSlug,
      itemId: row.feed_item_id,
      depth: "read",
    });
    results.push(result);
    if (result.status === "ok") {
      markReadingListProcessed({
        id: row.id,
        status: "read",
        feedItemId: row.feed_item_id,
      });
    } else {
      // Both "error" and "skipped" (thin/paywalled/empty) must leave the
      // queue — otherwise the same thin URLs re-burn a slot every hour.
      markReadingListProcessed({
        id: row.id,
        status: "skipped",
        feedItemId: row.feed_item_id,
        skipReason: result.error ?? result.status,
      });
    }
  }
  return {
    depth: "read",
    itemsConsidered: batch.length,
    itemsProcessed: results.filter((r) => r.status === "ok").length,
    itemsErrored: results.filter((r) => r.status === "error").length,
    results,
  };
}

export async function runForAllAgents(args: {
  skim?: number;
  read?: number;
  deep?: number;
  readingList?: number;
  watch?: number;
  /** Take each agent's feeds lock just before its run; locked agents are skipped. */
  lockOwner?: string;
  signal?: AbortSignal;
}): Promise<AgentRunResult[]> {
  const { lockOwner, ...limits } = args;
  // Expire stale reading-list items once per run, before any agent picks
  // from its queue. Cheap idempotent sweep.
  try {
    expireOldReadingList();
  } catch {
    /* non-fatal — the per-agent passes still run */
  }
  const { listAgents } = await import("@/lib/agents");
  const agents = listAgents().filter(
    (a) => a.feeds_enabled === 1 && a.active === 1,
  );
  const out: AgentRunResult[] = [];
  const { feedsAgentLockMs } = await import("./watch-flag");
  for (const a of agents) {
    if (args.signal?.aborted) break;
    const lock = `feeds:agent:${a.slug}`;
    if (lockOwner && !acquireLock(lock, lockOwner, feedsAgentLockMs())) {
      out.push({ agentSlug: a.slug, passes: [], skipped: "locked" });
      continue;
    }
    try {
      out.push(await runForAgent({ agentSlug: a.slug, ...limits }));
    } catch (e) {
      out.push({
        agentSlug: a.slug,
        passes: [
          {
            depth: "skim",
            itemsConsidered: 0,
            itemsProcessed: 0,
            itemsErrored: 1,
            results: [
              {
                itemId: 0,
                depth: "skim",
                status: "error",
                error: e instanceof Error ? e.message : String(e),
              },
            ],
          },
        ],
      });
    } finally {
      if (lockOwner) releaseLock(lock, lockOwner);
    }
  }
  return out;
}
