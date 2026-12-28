/**
 * Digest posts: an agent writes a markdown post from its own reading
 * history, on whatever cadence its scheduler job runs.
 *
 * Per run: collect qualifying reads in the window, drop anything the ledger
 * says was already covered, skip unless something was read since the last
 * post, ask the model for the post, keep only sourced items, then write the
 * file and the ledger rows in one transaction.
 *
 * Tables: digest_posts (one row per written post) + digest_post_items (the
 * ledger). Agent-scoped dedupe also honors feed_item_features.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join } from "node:path";
import { generateText } from "ai";
import { appConfig } from "@/config/app";
import { buildThemeMap, topThemes } from "@/lib/agent-digest";
import { getAgent } from "@/lib/agents";
import { getDb } from "@/lib/db";
import { getAgentReadNotes, type AgentReadRow } from "@/lib/feeds";
import { normalizeItemUrl } from "@/lib/feed-url";
import { getChatModels } from "@/lib/models";
import { getLanguageModel } from "@/lib/providers";
import { acquireLock, releaseLock } from "@/lib/scheduler/locks";
import { briefingFeaturedBounds, type DigestPostConfig } from "./digest-config";
import {
  type DigestRecentItem,
  buildDigestPrompt,
  buildFrontmatter,
  dropUnlistedMedia,
  dropUnsourcedItems,
  ensureTitlePrefix,
  extractImages,
  featuredSections,
  fillTemplate,
  limitBriefingBullets,
  limitItemSections,
  linkedCandidates,
  parsePostOutput,
  publishedDate,
  renderPostFile,
  slugify,
  sqliteDateToMs,
  staleness,
  toSqliteDate,
  youtubeWatchUrl,
  zonedDate,
  type DigestCandidate,
  type DigestTheme,
} from "./digest-format";
import { agyModelName, generateWithAgy } from "./agy-generate";
import { fallbackForReadingModel, isLlmUsageError } from "./reading-models";

const DEFAULT_MODEL = "claude-sonnet-5";
const VOICE_FILE_MAX_CHARS = 12_000;
const LOCK_TTL_MS = 15 * 60_000;
// Thinking counts against this on models that always think (Opus 5.5).
const MAX_OUTPUT_TOKENS = 16_000;
const DEPTH_RANK = { skim: 1, read: 2, deep: 3 } as const;

export type DigestGenerate = (args: { prompt: string; model: string; signal?: AbortSignal }) => Promise<string>;

/** Thrown by a generator when the model stopped at its output limit. */
export class DigestTruncatedError extends Error {
  constructor(model: string) {
    super(`${model} hit the output token limit; the post was cut off`);
    this.name = "DigestTruncatedError";
  }
}

export type DigestPostResult = {
  status: "written" | "skipped" | "rejected" | "dry_run";
  agentSlug: string;
  stream: string;
  reason?: string;
  candidates: number;
  newCandidates: number;
  model?: string;
  title?: string;
  path?: string;
  postUrl?: string;
  postId?: number;
  items?: Array<{ url: string; title: string | null }>;
  dropped?: string[];
  trimmed?: string[];
  droppedMedia?: string[];
  content?: string;
};

export type DbDigestPost = {
  id: number;
  agent_slug: string;
  stream: string;
  title: string;
  path: string | null;
  post_url: string | null;
  model: string | null;
  window_start: string;
  candidate_count: number;
  item_count: number;
  created_at: string;
};

// ─── Paths ───

function agentContextDir(agentSlug: string): string {
  return join(appConfig.paths.dataDir, "context", "agents", agentSlug);
}

export function resolveDigestOutputDir(config: DigestPostConfig): string {
  const dir = config.output.dir;
  if (!dir) return join(appConfig.paths.dataDir, "digest-posts", config.agentSlug, config.stream);
  if (dir === "~" || dir.startsWith("~/")) return join(homedir(), dir.slice(1));
  return isAbsolute(dir) ? dir : join(appConfig.paths.dataDir, dir);
}

function readContextFile(agentSlug: string, file: string): string | null {
  const path = join(agentContextDir(agentSlug), file);
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf-8").slice(0, VOICE_FILE_MAX_CHARS);
}

// ─── Ledger ───

export function latestDigestPost(agentSlug: string, stream: string): DbDigestPost | null {
  return (
    (getDb()
      .prepare(
        `SELECT * FROM digest_posts
          WHERE agent_slug = ? AND stream = ?
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
      )
      .get(agentSlug, stream) as DbDigestPost | undefined) ?? null
  );
}

export function listDigestPosts(args: {
  agentSlug: string;
  stream?: string;
  limit?: number;
}): DbDigestPost[] {
  const limit = Math.min(Math.max(args.limit ?? 20, 1), 200);
  const where = args.stream ? "agent_slug = ? AND stream = ?" : "agent_slug = ?";
  const vals: unknown[] = args.stream ? [args.agentSlug, args.stream] : [args.agentSlug];
  return getDb()
    .prepare(
      `SELECT * FROM digest_posts WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(...vals, limit) as DbDigestPost[];
}

/** url_norms already covered for this config's dedupe scope and window. */
export function coveredUrlNorms(config: DigestPostConfig, now: Date): Set<string> {
  const db = getDb();
  const { scope, days } = config.dedupe;
  const cutoff = days > 0 ? toSqliteDate(new Date(now.getTime() - days * 86_400_000)) : null;
  const out = new Set<string>();

  const itemConds = ["agent_slug = ?"];
  const itemVals: unknown[] = [config.agentSlug];
  if (scope === "stream") {
    itemConds.push("stream = ?");
    itemVals.push(config.stream);
  }
  if (cutoff) {
    itemConds.push("created_at >= ?");
    itemVals.push(cutoff);
  }
  const items = db
    .prepare(`SELECT url_norm FROM digest_post_items WHERE ${itemConds.join(" AND ")}`)
    .all(...itemVals) as Array<{ url_norm: string }>;
  for (const row of items) out.add(row.url_norm);

  if (scope === "agent") {
    const featConds = ["agent_slug = ?"];
    const featVals: unknown[] = [config.agentSlug];
    if (cutoff) {
      featConds.push("featured_at >= ?");
      featVals.push(cutoff.slice(0, 10));
    }
    const features = db
      .prepare(`SELECT url_norm FROM feed_item_features WHERE ${featConds.join(" AND ")}`)
      .all(...featVals) as Array<{ url_norm: string }>;
    for (const row of features) out.add(row.url_norm);
  }
  return out;
}

/** Items from this scope's last `cooldownPosts` posts or last `cooldownDays` days, newest first. */
export function recentlyFeaturedItems(config: DigestPostConfig, now: Date): DigestRecentItem[] {
  const { scope, cooldownPosts, cooldownDays } = config.dedupe;
  if (cooldownPosts <= 0 && cooldownDays <= 0) return [];
  const scopeConds = ["p.agent_slug = ?"];
  const scopeVals: unknown[] = [config.agentSlug];
  if (scope === "stream") {
    scopeConds.push("p.stream = ?");
    scopeVals.push(config.stream);
  }
  const windowConds: string[] = [];
  const windowVals: unknown[] = [];
  if (cooldownPosts > 0) {
    windowConds.push(
      `p.id IN (SELECT p.id FROM digest_posts p WHERE ${scopeConds.join(" AND ")}
                 ORDER BY p.created_at DESC, p.id DESC LIMIT ?)`,
    );
    windowVals.push(...scopeVals, cooldownPosts);
  }
  if (cooldownDays > 0) {
    windowConds.push("p.created_at >= ?");
    windowVals.push(toSqliteDate(new Date(now.getTime() - cooldownDays * 86_400_000)));
  }
  return getDb()
    .prepare(
      `SELECT i.url, i.title, f.title AS feed_title, p.created_at AS featured_at
         FROM digest_post_items i
         JOIN digest_posts p ON p.id = i.post_id
         LEFT JOIN feed_items fi ON fi.id = i.feed_item_id
         LEFT JOIN feeds f ON f.id = fi.feed_id
        WHERE ${scopeConds.join(" AND ")} AND (${windowConds.join(" OR ")})
        ORDER BY p.created_at DESC, p.id DESC, i.rowid ASC`,
    )
    .all(...scopeVals, ...windowVals)
    .map((r) => {
      const row = r as { url: string; title: string | null; feed_title: string | null; featured_at: string };
      return { url: row.url, title: row.title, feedTitle: row.feed_title, featuredAt: row.featured_at };
    });
}

// ─── Candidates ───

type ReadRow = {
  feed_item_id: number;
  read_mode: "skim" | "read" | "deep";
  interest_score: number | null;
  surprise_score: number | null;
  brief: string | null;
  read_at: string;
  url: string;
  url_norm: string | null;
  title: string | null;
  item_summary: string | null;
  published_at: string | null;
  feed_title: string | null;
  feed_url: string;
};

export function loadDigestCandidates(
  config: DigestPostConfig,
  now: Date,
): { windowStart: Date; candidates: DigestCandidate[]; covered: number } {
  const sel = config.selection;
  const windowStart = new Date(now.getTime() - sel.windowDays * 86_400_000);
  const rows = getDb()
    .prepare(
      `SELECT ar.feed_item_id, ar.read_mode, ar.interest_score, ar.surprise_score,
              ar.brief, ar.read_at,
              fi.url, fi.url_norm, fi.title, fi.summary AS item_summary,
              fi.published_at, f.title AS feed_title, f.url AS feed_url
         FROM agent_reads ar
         JOIN feed_items fi ON fi.id = ar.feed_item_id
         JOIN feeds f ON f.id = fi.feed_id
        WHERE ar.agent_slug = ?
          AND ar.read_at >= ? AND ar.read_at <= ?
          AND ar.interest_score >= ?
          AND ar.read_mode IN (${sel.depths.map(() => "?").join(", ")})
        ORDER BY ar.interest_score DESC, ar.read_at DESC
        LIMIT 2000`,
    )
    .all(
      config.agentSlug,
      toSqliteDate(windowStart),
      toSqliteDate(now),
      sel.minInterest,
      ...sel.depths,
    ) as ReadRow[];

  const feedPatterns = sel.feedUrlPatterns.map((p) => p.toLowerCase());
  const byItem = new Map<number, DigestCandidate>();
  for (const r of rows) {
    if (feedPatterns.length && !feedPatterns.some((p) => r.feed_url.toLowerCase().includes(p))) {
      continue;
    }
    const prev = byItem.get(r.feed_item_id);
    if (!prev) {
      byItem.set(r.feed_item_id, {
        feedItemId: r.feed_item_id,
        url: r.url,
        urlNorm: r.url_norm || normalizeItemUrl(r.url),
        title: r.title,
        feedTitle: r.feed_title,
        publishedAt: r.published_at,
        interestScore: r.interest_score,
        surpriseScore: r.surprise_score,
        depth: r.read_mode,
        firstReadAt: r.read_at,
        lastReadAt: r.read_at,
        summary: r.item_summary,
        take: null,
        brief: r.brief,
        highlights: [],
        images: [],
        videoUrl: youtubeWatchUrl(r.url),
      });
      continue;
    }
    prev.interestScore = Math.max(prev.interestScore ?? 0, r.interest_score ?? 0);
    if (r.surprise_score != null) {
      prev.surpriseScore = Math.max(prev.surpriseScore ?? 0, r.surprise_score);
    }
    if (r.read_at < prev.firstReadAt) prev.firstReadAt = r.read_at;
    if (r.read_at > prev.lastReadAt) prev.lastReadAt = r.read_at;
    if (DEPTH_RANK[r.read_mode] > DEPTH_RANK[prev.depth]) {
      prev.depth = r.read_mode;
      if (r.brief) prev.brief = r.brief;
    } else if (!prev.brief && r.brief) {
      prev.brief = r.brief;
    }
  }

  const covered = coveredUrlNorms(config, now);
  const patterns = sel.excludeUrlPatterns.map((p) => p.toLowerCase());
  let coveredCount = 0;
  const pool: DigestCandidate[] = [];
  for (const c of byItem.values()) {
    if (covered.has(c.urlNorm)) {
      coveredCount += 1;
      continue;
    }
    const lower = c.url.toLowerCase();
    if (patterns.some((p) => lower.includes(p))) continue;
    if (sel.maxPublishedAgeDays != null) {
      const { days } = staleness(publishedDate(c), now);
      if (days != null && days > sel.maxPublishedAgeDays) continue;
    }
    pool.push(c);
  }

  const notes = getAgentReadNotes(config.agentSlug, pool.map((c) => c.feedItemId));
  const candidates: DigestCandidate[] = [];
  for (const c of pool) {
    const n = notes.get(c.feedItemId);
    if (n) {
      c.take = n.take;
      c.highlights = n.highlights;
      if (n.summary) c.summary = n.summary;
    }
    if (sel.requireNotes && !(c.take || c.brief || "").trim()) continue;
    candidates.push(c);
  }
  candidates.sort(
    (a, b) =>
      (b.interestScore ?? 0) - (a.interestScore ?? 0) || b.lastReadAt.localeCompare(a.lastReadAt),
  );
  if (config.style.media) attachImages(candidates.slice(0, sel.maxCandidates));
  return { windowStart, candidates, covered: coveredCount };
}

function attachImages(candidates: DigestCandidate[]): void {
  if (!candidates.length) return;
  const rows = getDb()
    .prepare(
      `SELECT id, COALESCE(final_url, url) AS base, content_markdown, content_html
         FROM feed_items WHERE id IN (${candidates.map(() => "?").join(", ")})`,
    )
    .all(...candidates.map((c) => c.feedItemId)) as Array<{
    id: number;
    base: string;
    content_markdown: string | null;
    content_html: string | null;
  }>;
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const c of candidates) {
    const row = byId.get(c.feedItemId);
    if (row) c.images = extractImages(row.content_markdown || row.content_html, row.base || c.url);
  }
}

function candidateThemes(candidates: DigestCandidate[]): DigestTheme[] {
  const rows = candidates.map(
    (c) =>
      ({ item_title: c.title, brief: c.take || c.brief, interest_score: c.interestScore }) as AgentReadRow,
  );
  return topThemes(buildThemeMap(rows), 6).map((t) => ({ label: t.label, readCount: t.readCount }));
}

// ─── Generation ───

function sonnetVersion(id: string): number[] {
  return (id.match(/^claude-sonnet-(\d+(?:[-.]\d+)*)/)?.[1] ?? "").split(/[-.]/).map(Number);
}

/** Newest registered Sonnet when DEFAULT_MODEL is not in this install's model list. */
export function defaultDigestModel(registered: string[]): string {
  if (registered.includes(DEFAULT_MODEL)) return DEFAULT_MODEL;
  const sonnets = registered.filter((id) => /^claude-sonnet-\d/.test(id));
  sonnets.sort((a, b) => {
    const va = sonnetVersion(a);
    const vb = sonnetVersion(b);
    for (let i = 0; i < Math.max(va.length, vb.length); i++) {
      const d = (vb[i] ?? 0) - (va[i] ?? 0);
      if (d) return d;
    }
    return 0;
  });
  return sonnets[0] ?? DEFAULT_MODEL;
}

export function resolveDigestModel(config: DigestPostConfig): string {
  return (
    config.model ||
    process.env.STRANGER_AGENTS_DIGEST_MODEL ||
    defaultDigestModel(getChatModels().map((m) => m.id))
  );
}

async function generateComplete(prompt: string, model: string, signal?: AbortSignal): Promise<string> {
  const agy = agyModelName(model);
  if (agy) return generateWithAgy(prompt, agy, { signal });
  const { text, finishReason } = await generateText({
    model: await getLanguageModel(model),
    prompt,
    abortSignal: signal,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
  });
  if (finishReason === "length") throw new DigestTruncatedError(model);
  return text;
}

const defaultGenerate: DigestGenerate = async ({ prompt, model, signal }) => {
  try {
    return await generateComplete(prompt, model, signal);
  } catch (err) {
    const fallback = isLlmUsageError(err) ? fallbackForReadingModel(model) : null;
    if (!fallback) throw err;
    return generateComplete(prompt, fallback, signal);
  }
};

function uniquePath(dir: string, stem: string, ext: string): string {
  let path = join(dir, `${stem}.${ext}`);
  for (let n = 2; existsSync(path); n++) path = join(dir, `${stem}-${n}.${ext}`);
  return path;
}

export async function runDigestPost(
  config: DigestPostConfig,
  opts: {
    now?: Date;
    dryRun?: boolean;
    generate?: DigestGenerate;
    log?: (line: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<DigestPostResult> {
  const now = opts.now ?? new Date();
  const log = opts.log ?? (() => {});
  const base = { agentSlug: config.agentSlug, stream: config.stream };

  const agent = getAgent(config.agentSlug);
  if (!agent) throw new Error(`Unknown agent: ${config.agentSlug}`);
  if (!agent.active) {
    return { ...base, status: "skipped", reason: "agent inactive", candidates: 0, newCandidates: 0 };
  }

  const lockName = `digest-post:${config.agentSlug}:${config.stream}`;
  const lockOwner = randomBytes(6).toString("hex");
  if (!opts.dryRun && !acquireLock(lockName, lockOwner, LOCK_TTL_MS)) {
    return { ...base, status: "skipped", reason: "another run holds the lock", candidates: 0, newCandidates: 0 };
  }

  try {
    const last = latestDigestPost(config.agentSlug, config.stream);
    if (last && config.cadence.minHoursBetweenPosts > 0) {
      const hours = (now.getTime() - sqliteDateToMs(last.created_at)) / 3_600_000;
      if (hours < config.cadence.minHoursBetweenPosts) {
        return {
          ...base,
          status: "skipped",
          reason: `last post ${hours.toFixed(1)}h ago (< ${config.cadence.minHoursBetweenPosts}h)`,
          candidates: 0,
          newCandidates: 0,
        };
      }
    }

    const { windowStart, candidates: pool, covered } = loadDigestCandidates(config, now);
    const fresh =
      last && !config.cadence.countCarryover
        ? pool.filter((c) => c.lastReadAt > last.created_at)
        : pool;
    log(`${pool.length} candidates (${covered} already covered), ${fresh.length} new since last post`);
    const counts = { candidates: pool.length, newCandidates: fresh.length };
    if (fresh.length === 0) {
      return { ...base, ...counts, status: "skipped", reason: "nothing new since the last post" };
    }
    if (fresh.length < config.cadence.minNewItems) {
      return {
        ...base,
        ...counts,
        status: "skipped",
        reason: `${fresh.length} new since the last post, need ${config.cadence.minNewItems}`,
      };
    }
    const isBriefing = config.style.preset === "briefing";
    const featuredBounds = isBriefing ? briefingFeaturedBounds(config.style) : null;
    const minPool = featuredBounds ? Math.max(config.style.minItems, featuredBounds.min) : config.style.minItems;
    if (pool.length < minPool) {
      return {
        ...base,
        ...counts,
        status: "skipped",
        reason: `${pool.length} candidates, need ${minPool}`,
      };
    }

    const candidates = pool.slice(0, config.selection.maxCandidates);
    const voice = config.style.voiceFiles
      .map((file) => ({ file, content: readContextFile(config.agentSlug, file) ?? "" }))
      .filter((v) => v.content.trim());
    let styleGuide: string | null = null;
    if (config.style.promptFile) {
      styleGuide = readContextFile(config.agentSlug, config.style.promptFile);
      if (styleGuide === null) {
        throw new Error(`promptFile not found in agent context: ${config.style.promptFile}`);
      }
    }
    const recentTitles = listDigestPosts({ agentSlug: config.agentSlug, limit: 10 }).map((p) => p.title);
    const recentItems = recentlyFeaturedItems(config, now);
    const prompt = buildDigestPrompt({
      config,
      agentName: agent.name,
      voice,
      styleGuide,
      candidates,
      themes: candidateThemes(candidates),
      recentTitles,
      recentItems,
      windowStart,
      now,
    });

    const model = resolveDigestModel(config);
    log(`generating with ${model} from ${candidates.length} candidates`);
    let raw: string;
    try {
      raw = await (opts.generate ?? defaultGenerate)({ prompt, model, signal: opts.signal });
    } catch (err) {
      if (!(err instanceof DigestTruncatedError)) throw err;
      return { ...base, ...counts, model, status: "rejected", reason: err.message };
    }

    const dateStr = zonedDate(now, config.output.timezone);
    const parsed = parsePostOutput(raw, `${config.name}: ${dateStr}`);
    parsed.title = ensureTitlePrefix(parsed.title, config.output.titlePrefix);
    const validNorms = new Set(candidates.map((c) => c.urlNorm));
    const { body, dropped } = dropUnsourcedItems(parsed.body, validNorms, { includeBullets: isBriefing });
    let limited: { body: string; trimmed: string[] };
    if (isBriefing && featuredBounds) {
      const limitedSections = limitItemSections(body, featuredBounds.max);
      const keptFeaturedNorms = new Set(featuredSections(limitedSections.body).urls.map(normalizeItemUrl));
      const maxBullets = Math.max(0, config.style.maxItems - keptFeaturedNorms.size);
      const limitedBullets = limitBriefingBullets(limitedSections.body, keptFeaturedNorms, maxBullets);
      if (limitedBullets.deduped.length) {
        log(`dropped ${limitedBullets.deduped.length} duplicate bullet item(s)`);
      }
      limited = {
        body: limitedBullets.body,
        trimmed: [...limitedSections.trimmed, ...limitedBullets.trimmed],
      };
    } else {
      limited = limitItemSections(body, config.style.maxItems);
    }
    const media = config.style.media
      ? dropUnlistedMedia(limited.body, candidates)
      : { body: limited.body, dropped: [] as string[] };
    parsed.body = media.body;
    if (media.dropped.length) log(`dropped ${media.dropped.length} unlisted media embed(s)`);
    const featured = linkedCandidates(parsed.body, candidates);
    if (dropped.length) log(`dropped ${dropped.length} unsourced item(s)`);
    if (limited.trimmed.length) log(`trimmed ${limited.trimmed.length} item(s) over maxItems`);
    if (isBriefing && featuredBounds) {
      const leadSections = featuredSections(parsed.body);
      const distinctLeadUrls = new Set(leadSections.urls.map(normalizeItemUrl));
      const keptLeadCount = Math.min(leadSections.count, distinctLeadUrls.size);
      if (keptLeadCount < featuredBounds.min) {
        return {
          ...base,
          ...counts,
          model,
          status: "rejected",
          reason: `post has ${keptLeadCount} featured section(s), need ${featuredBounds.min}`,
          dropped,
          content: raw,
        };
      }
    }
    if (featured.length < config.style.minItems) {
      return {
        ...base,
        ...counts,
        model,
        status: "rejected",
        reason: `post links ${featured.length} candidate(s), need ${config.style.minItems}`,
        dropped,
        content: raw,
      };
    }

    const slug = slugify(parsed.title);
    const prefix = config.output.titlePrefix;
    const shortSlug =
      (prefix && parsed.title.startsWith(prefix) ? slugify(parsed.title.slice(prefix.length)) : "") || slug;
    const vars = { date: dateStr, slug, shortSlug, stream: config.stream, agent: config.agentSlug };
    const ext = config.output.extension;
    const dir = resolveDigestOutputDir(config);
    const path = uniquePath(dir, fillTemplate(config.output.filename, vars), ext);
    const file = basename(path, extname(path));
    const postUrl = config.output.postUrl
      ? fillTemplate(config.output.postUrl, { ...vars, file })
      : undefined;
    const content = renderPostFile({
      frontmatter: buildFrontmatter({ config, parsed, now, sources: featured.map((c) => c.url) }),
      body: parsed.body,
      mdx: ext === "mdx",
    });
    const items = featured.map((c) => ({ url: c.url, title: c.title }));
    const result = {
      ...base,
      ...counts,
      model,
      title: parsed.title,
      path,
      postUrl,
      items,
      dropped,
      trimmed: limited.trimmed,
      droppedMedia: media.dropped,
      content,
    };

    if (opts.dryRun) return { ...result, status: "dry_run" };

    const db = getDb();
    const createdAt = toSqliteDate(now);
    const postId = db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO digest_posts
             (agent_slug, stream, title, path, post_url, model, window_start,
              candidate_count, item_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          config.agentSlug,
          config.stream,
          parsed.title,
          path,
          postUrl ?? null,
          model,
          toSqliteDate(windowStart),
          candidates.length,
          featured.length,
          createdAt,
        );
      const id = Number(info.lastInsertRowid);
      const insertItem = db.prepare(
        `INSERT OR IGNORE INTO digest_post_items
           (post_id, agent_slug, stream, feed_item_id, url, url_norm, title, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFeature = db.prepare(
        `INSERT OR IGNORE INTO feed_item_features
           (agent_slug, url, url_norm, title, post_url, post_title, featured_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const c of featured) {
        insertItem.run(id, config.agentSlug, config.stream, c.feedItemId, c.url, c.urlNorm, c.title, createdAt);
        if (postUrl) {
          insertFeature.run(config.agentSlug, c.url, c.urlNorm, c.title, postUrl, parsed.title, dateStr);
        }
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, content, { encoding: "utf-8", flag: "wx" });
      return id;
    })();
    log(`wrote ${path} (${featured.length} items)`);
    return { ...result, status: "written", postId };
  } finally {
    if (!opts.dryRun) releaseLock(lockName, lockOwner);
  }
}
