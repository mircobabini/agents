/**
 * Weekly reading digest per agent — a deterministic pass over the last 7
 * days of `agent_reads` that surfaces top themes, standout items, and
 * emerging interests (topics that grew week-over-week).
 *
 * Unlike INTERESTS.md refresh (lib/agent-interests.ts), this is not an LLM
 * pass: themes are a weighted keyword/phrase cluster over titles + briefs
 * (weighted by each read's interest_score), so a digest is cheap enough to
 * run on every scheduler tick with a per-agent freshness gate.
 *
 * Output destinations are configurable per agent via
 * <dataDir>/context/agents/<slug>/digest-config.json (all optional,
 * defaults below). Slack DM and Crier blog post are wired but OFF by
 * default — this app has no agent-owner Slack mapping or blog-publish
 * path today, so those two remain stubs until an operator wires delivery.
 *
 * File: <dataDir>/context/agents/<slug>/digests/<YYYY-MM-DD>.md
 * Consumers:
 *   - reading_history / chat tool (generate_weekly_digest, on-demand)
 *   - feeds:weekly_digest scheduler job (weekly cron, disabled by default)
 *   - lib/agent-interests.ts refresh prompt (reads the latest digest, once fresh)
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appConfig } from "@/config/app";
import { getAgent } from "@/lib/agents";
import { searchAgentReads, agentReadsStats, type AgentReadRow } from "@/lib/feeds";
import { autoMemFetch } from "@/lib/tools/helpers";

const DIGEST_DIRNAME = "digests";
const WINDOW_DAYS_DEFAULT = 7;
const REFRESH_MIN_AGE_DAYS = 7;
const AUTOMEM_TIMEOUT_MS = 4000;
const MAX_THEMES = 6;
const MAX_STANDOUTS = 5;
const MAX_EMERGING = 5;

// ─── Output config ───

export type DigestOutputConfig = {
  /** Store a compact recap in AutoMem, tagged agent:<slug> + digest. Default true. */
  automem: boolean;
  /** Write the full markdown digest to disk. Default true. */
  file: boolean;
  /** Slack DM to the agent's owner. Wired but off — no owner->Slack mapping exists yet. */
  slackDm: boolean;
  /** Per-agent Crier-style blog post. Wired but off — no publish path exists yet. */
  crierPost: boolean;
};

export const DEFAULT_DIGEST_OUTPUTS: DigestOutputConfig = {
  automem: true,
  file: true,
  slackDm: false,
  crierPost: false,
};

function getAgentDigestConfigPath(agentSlug: string): string {
  return join(appConfig.paths.dataDir, "context", "agents", agentSlug, "digest-config.json");
}

/** Per-agent override file, e.g. {"slackDm": true}. Missing/invalid = defaults. */
export function loadDigestOutputConfig(agentSlug: string): DigestOutputConfig {
  const path = getAgentDigestConfigPath(agentSlug);
  if (!existsSync(path)) return { ...DEFAULT_DIGEST_OUTPUTS };
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<DigestOutputConfig>;
    return { ...DEFAULT_DIGEST_OUTPUTS, ...raw };
  } catch {
    return { ...DEFAULT_DIGEST_OUTPUTS };
  }
}

// ─── Paths ───

export function getAgentDigestsDir(agentSlug: string): string {
  return join(appConfig.paths.dataDir, "context", "agents", agentSlug, DIGEST_DIRNAME);
}

function dateStamp(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function getAgentDigestPath(agentSlug: string, forDate: Date = new Date()): string {
  return join(getAgentDigestsDir(agentSlug), `${dateStamp(forDate)}.md`);
}

/** Most recently written digest file for this agent, or null if none exist. */
export function getLatestAgentDigestFile(
  agentSlug: string,
): { path: string; date: string; modified_at: string; content: string } | null {
  const dir = getAgentDigestsDir(agentSlug);
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f));
  if (files.length === 0) return null;
  files.sort();
  const latest = files[files.length - 1];
  const path = join(dir, latest);
  const stat = statSync(path);
  return {
    path,
    date: latest.replace(/\.md$/, ""),
    modified_at: stat.mtime.toISOString(),
    content: readFileSync(path, "utf-8"),
  };
}

/** True when any agent has a dated digest on disk (feature grandfathering). */
export function anyAgentDigestFiles(): boolean {
  const agentsDir = join(appConfig.paths.dataDir, "context", "agents");
  if (!existsSync(agentsDir)) return false;
  return readdirSync(agentsDir).some((slug) => {
    const dir = join(agentsDir, slug, DIGEST_DIRNAME);
    try {
      return readdirSync(dir).some((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f));
    } catch {
      return false;
    }
  });
}

// ─── Theme extraction (weighted keyword clustering) ───

const STOPWORDS = new Set(
  "a about after again against all also am an and any are as at be because been before being below between both but by can cant could did do does doing down during each few for from further had has have having he her here hers herself him himself his how i if in into is it its itself just me more most my myself no nor not now of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours yourself yourselves new latest today this week says say said via using use uses one two get gets going go goes made make makes like just really much many more most another another's part into onto per vs amid amidst".split(
    " ",
  ),
);

function significantWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9'-]{2,}/g) || []).filter(
    (w) => !STOPWORDS.has(w) && w.length >= 4,
  );
}

/**
 * Unigrams + adjacent bigrams from a read's title + brief, deduped.
 * Deliberately excludes feed_title — feed/publication names ("Weekly",
 * "Blog", "Infra") are not topics and were drowning out real themes.
 */
function extractTokens(read: AgentReadRow): Set<string> {
  const words = significantWords(`${read.item_title || ""} ${read.brief || ""}`);
  const tokens = new Set<string>();
  for (const w of words) tokens.add(w);
  for (let i = 0; i < words.length - 1; i++) {
    tokens.add(`${words[i]} ${words[i + 1]}`);
  }
  return tokens;
}

type ThemeAccum = { weight: number; count: number; titles: string[] };

/** Weighted token map: token -> {weight (sum of interest scores), count (reads mentioning it), sample titles}. */
export function buildThemeMap(reads: AgentReadRow[]): Map<string, ThemeAccum> {
  const map = new Map<string, ThemeAccum>();
  for (const read of reads) {
    const weight = Math.max(0, Math.min(10, read.interest_score ?? 5));
    const tokens = extractTokens(read);
    for (const token of tokens) {
      const entry = map.get(token) ?? { weight: 0, count: 0, titles: [] };
      entry.weight += weight;
      entry.count += 1;
      if (entry.titles.length < 3 && read.item_title && !entry.titles.includes(read.item_title)) {
        entry.titles.push(read.item_title);
      }
      map.set(token, entry);
    }
  }
  return map;
}

export type DigestTheme = {
  label: string;
  weight: number;
  readCount: number;
  sampleTitles: string[];
};

/**
 * Candidate theme tokens after the noise floor (2+ reads, or one
 * very-high-interest read) and a subsumption pass: a single word is
 * dropped when a bigram containing it captures comparable weight, since
 * the phrase is the more specific — and more useful — theme label
 * ("agent orchestration" beats "agent" + "orchestration" as two entries).
 */
function dedupedThemeCandidates(themeMap: Map<string, ThemeAccum>): Array<[string, ThemeAccum]> {
  const candidates = Array.from(themeMap.entries()).filter(
    ([, v]) => v.count >= 2 || v.weight >= 8,
  );
  const bigrams = candidates.filter(([label]) => label.includes(" "));
  return candidates.filter(([label, v]) => {
    if (label.includes(" ")) return true;
    const subsumedBy = bigrams.find(
      ([bigramLabel, bigramV]) =>
        bigramLabel.split(" ").includes(label) && bigramV.weight >= v.weight * 0.85,
    );
    return !subsumedBy;
  });
}

/** Top themes by weighted score. Requires 2+ reads (or one very high-interest read) to filter one-off noise. */
export function topThemes(themeMap: Map<string, ThemeAccum>, limit = MAX_THEMES): DigestTheme[] {
  return dedupedThemeCandidates(themeMap)
    .sort((a, b) => b[1].weight - a[1].weight)
    .slice(0, limit)
    .map(([label, v]) => ({
      label,
      weight: Math.round(v.weight * 10) / 10,
      readCount: v.count,
      sampleTitles: v.titles,
    }));
}

export type DigestEmerging = {
  label: string;
  currentWeight: number;
  previousWeight: number;
  growth: number;
};

/** Themes whose weighted score grew meaningfully vs. the prior window (or are brand new this window). */
export function emergingThemes(
  currentMap: Map<string, ThemeAccum>,
  previousMap: Map<string, ThemeAccum>,
  limit = MAX_EMERGING,
): DigestEmerging[] {
  const out: DigestEmerging[] = [];
  for (const [label, cur] of dedupedThemeCandidates(currentMap)) {
    const prevWeight = previousMap.get(label)?.weight ?? 0;
    const growth = cur.weight - prevWeight;
    const isNew = prevWeight === 0 && cur.weight >= 6;
    const isGrowing = prevWeight > 0 && growth >= 4;
    if (isNew || isGrowing) {
      out.push({
        label,
        currentWeight: Math.round(cur.weight * 10) / 10,
        previousWeight: Math.round(prevWeight * 10) / 10,
        growth: Math.round(growth * 10) / 10,
      });
    }
  }
  return out.sort((a, b) => b.growth - a.growth).slice(0, limit);
}

export type DigestStandout = {
  title: string | null;
  url: string;
  feedTitle: string | null;
  interestScore: number | null;
  surpriseScore: number | null;
  depth: "skim" | "read" | "deep" | null;
  brief: string | null;
};

// ─── Digest assembly ───

export type AgentDigest = {
  agentSlug: string;
  windowDays: number;
  generatedAt: string;
  totalReads: number;
  uniqueItems: number;
  themes: DigestTheme[];
  standouts: DigestStandout[];
  emerging: DigestEmerging[];
};

export function assembleDigest(args: {
  agentSlug: string;
  windowDays: number;
  currentReads: AgentReadRow[];
  previousReads: AgentReadRow[];
  standoutSource: DigestStandout[];
  totalReads: number;
  uniqueItems: number;
}): AgentDigest {
  const currentMap = buildThemeMap(args.currentReads);
  const previousMap = buildThemeMap(args.previousReads);
  return {
    agentSlug: args.agentSlug,
    windowDays: args.windowDays,
    generatedAt: new Date().toISOString(),
    totalReads: args.totalReads,
    uniqueItems: args.uniqueItems,
    themes: topThemes(currentMap),
    standouts: args.standoutSource.slice(0, MAX_STANDOUTS),
    emerging: emergingThemes(currentMap, previousMap),
  };
}

export function formatDigestMarkdown(digest: AgentDigest, agentName: string): string {
  const lines: string[] = [];
  lines.push(`# ${agentName}'s Weekly Reading Digest`);
  lines.push("");
  lines.push(
    `Window: last ${digest.windowDays} days — ${digest.totalReads} reads across ${digest.uniqueItems} items. Generated ${digest.generatedAt.slice(0, 10)}.`,
  );
  lines.push("");
  lines.push("## Top Themes");
  if (digest.themes.length === 0) {
    lines.push("_Not enough reads this window to cluster themes._");
  } else {
    for (const t of digest.themes) {
      lines.push(`- **${t.label}** (${t.readCount} reads, weight ${t.weight})`);
      for (const title of t.sampleTitles) lines.push(`  - ${title}`);
    }
  }
  lines.push("");
  lines.push("## Standout Items");
  if (digest.standouts.length === 0) {
    lines.push("_No scored reads this window._");
  } else {
    for (const s of digest.standouts) {
      const score = s.interestScore != null ? `★${s.interestScore.toFixed(1)}` : "—";
      lines.push(`- ${score} [${s.depth ?? "?"}] ${s.title || s.url}${s.feedTitle ? ` (${s.feedTitle})` : ""}`);
      if (s.brief) lines.push(`  - ${s.brief}`);
    }
  }
  lines.push("");
  lines.push("## Emerging Interests");
  if (digest.emerging.length === 0) {
    lines.push("_Nothing grew meaningfully vs. the prior week._");
  } else {
    for (const e of digest.emerging) {
      lines.push(
        `- **${e.label}** — weight ${e.previousWeight} → ${e.currentWeight} (+${e.growth})`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

function buildAutoMemSummary(digest: AgentDigest, filePath: string): string {
  const themeLabels = digest.themes.slice(0, 3).map((t) => t.label).join(", ") || "none";
  const emergingLabels = digest.emerging.slice(0, 3).map((e) => e.label).join(", ") || "none";
  const top = digest.standouts[0];
  const standoutBit = top
    ? `Standout: "${(top.title || top.url).slice(0, 80)}"${top.interestScore != null ? ` (★${top.interestScore.toFixed(1)})` : ""}.`
    : "";
  const content =
    `WEEKLY DIGEST ${digest.generatedAt.slice(0, 10)} for ${digest.agentSlug}: ` +
    `${digest.totalReads} reads, ${digest.uniqueItems} items. ` +
    `Top themes: ${themeLabels}. ${standoutBit} Emerging: ${emergingLabels}. Full digest: ${filePath}`;
  return content.length > 480 ? `${content.slice(0, 477)}...` : content;
}

async function automem(path: string, options?: RequestInit): Promise<unknown | null> {
  try {
    return await autoMemFetch(path, { ...options, signal: AbortSignal.timeout(AUTOMEM_TIMEOUT_MS) });
  } catch {
    return null;
  }
}

async function storeDigestMemory(agentSlug: string, digest: AgentDigest, filePath: string): Promise<boolean> {
  const content = buildAutoMemSummary(digest, filePath);
  const data = (await automem("/memory", {
    method: "POST",
    body: JSON.stringify({
      content,
      type: "Context",
      tags: ["digest", "weekly-digest", `agent:${agentSlug.toLowerCase()}`],
      importance: 0.6,
      confidence: 0.9,
    }),
  })) as { memory_id?: string } | null;
  return Boolean(data?.memory_id);
}

/**
 * NOT IMPLEMENTED — wired but off by default (DEFAULT_DIGEST_OUTPUTS.slackDm = false).
 * This app has no agent-owner -> Slack-user mapping today (the `users` table has
 * no Slack identifier column, and DM delivery lives in the separate Stranger
 * Agents Gateway plugin, not here). Flip the config flag once a delivery
 * channel is wired.
 */
async function sendDigestSlackDm(
  agentSlug: string,
  _digest: AgentDigest,
): Promise<{ ok: false; reason: string }> {
  return {
    ok: false,
    reason: `slackDm output requested for ${agentSlug} but no owner->Slack mapping is implemented yet`,
  };
}

/**
 * NOT IMPLEMENTED — wired but off by default (DEFAULT_DIGEST_OUTPUTS.crierPost = false).
 * No per-agent external blog publish path is wired yet.
 */
async function publishDigestToCrier(
  agentSlug: string,
  _digest: AgentDigest,
): Promise<{ ok: false; reason: string }> {
  return {
    ok: false,
    reason: `crierPost output requested for ${agentSlug} but no per-agent publish path is implemented yet`,
  };
}

export type GenerateDigestResult = {
  ok: boolean;
  agentSlug: string;
  status: "generated" | "fresh" | "skipped" | "error";
  reason?: string;
  error?: string;
  path?: string;
  digest?: AgentDigest;
  outputs?: {
    file: boolean;
    automem: boolean;
    slackDm: { attempted: boolean; ok: boolean; reason?: string };
    crierPost: { attempted: boolean; ok: boolean; reason?: string };
  };
};

/**
 * Generate (or reuse, if fresh) the weekly digest for one agent. Freshness-
 * gated like refreshAgentInterests: skips regeneration if the latest digest
 * file is younger than REFRESH_MIN_AGE_DAYS, unless force is set.
 */
export async function generateAgentDigest(args: {
  agentSlug: string;
  force?: boolean;
  windowDays?: number;
}): Promise<GenerateDigestResult> {
  const { agentSlug, force } = args;
  const windowDays = args.windowDays ?? WINDOW_DAYS_DEFAULT;

  const agent = getAgent(agentSlug);
  if (!agent) {
    return { ok: false, agentSlug, status: "error", error: `Unknown agent: ${agentSlug}` };
  }
  if (!agent.active) {
    return { ok: false, agentSlug, status: "skipped", reason: "agent inactive" };
  }

  const latest = getLatestAgentDigestFile(agentSlug);
  if (!force && latest) {
    const ageDays = (Date.now() - new Date(latest.modified_at).getTime()) / (1000 * 60 * 60 * 24);
    if (ageDays < REFRESH_MIN_AGE_DAYS) {
      return {
        ok: true,
        agentSlug,
        status: "fresh",
        reason: `Last digest ${ageDays.toFixed(1)}d ago (<${REFRESH_MIN_AGE_DAYS}d threshold)`,
        path: latest.path,
      };
    }
  }

  const stats = agentReadsStats({ agentSlug, sinceDays: windowDays, topLimit: MAX_STANDOUTS });
  if (stats.totalReads === 0) {
    return { ok: true, agentSlug, status: "skipped", reason: `no reads in the last ${windowDays} days` };
  }

  const currentReads = searchAgentReads({ agentSlug, sinceDays: windowDays, limit: 100 });
  const previousReads = searchAgentReads({
    agentSlug,
    sinceDays: windowDays * 2,
    untilDays: windowDays,
    limit: 100,
  });

  const standouts: DigestStandout[] = stats.topItems.map((item) => ({
    title: item.title,
    url: item.url,
    feedTitle: item.feed_title,
    interestScore: item.max_interest_score,
    surpriseScore: item.max_surprise_score,
    depth: item.max_depth,
    brief: item.latest_brief,
  }));

  const digest = assembleDigest({
    agentSlug,
    windowDays,
    currentReads,
    previousReads,
    standoutSource: standouts,
    totalReads: stats.totalReads,
    uniqueItems: stats.uniqueItems,
  });

  const outputs = loadDigestOutputConfig(agentSlug);
  let path: string | undefined;

  if (outputs.file) {
    const dir = getAgentDigestsDir(agentSlug);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    path = getAgentDigestPath(agentSlug);
    writeFileSync(path, formatDigestMarkdown(digest, agent.name), "utf-8");
  }

  let automemOk = false;
  if (outputs.automem) {
    automemOk = await storeDigestMemory(agentSlug, digest, path ?? "(file output disabled)");
  }

  const slackResult = outputs.slackDm
    ? { attempted: true, ...(await sendDigestSlackDm(agentSlug, digest)) }
    : { attempted: false, ok: false as const };
  const crierResult = outputs.crierPost
    ? { attempted: true, ...(await publishDigestToCrier(agentSlug, digest)) }
    : { attempted: false, ok: false as const };

  return {
    ok: true,
    agentSlug,
    status: "generated",
    path,
    digest,
    outputs: {
      file: outputs.file && Boolean(path),
      automem: outputs.automem && automemOk,
      slackDm: slackResult,
      crierPost: crierResult,
    },
  };
}

/** Bulk generation across every active feeds_enabled agent. Honors the freshness gate unless force=true. */
export async function generateAllAgentDigests(args?: {
  force?: boolean;
  windowDays?: number;
}): Promise<GenerateDigestResult[]> {
  const { listAgents } = await import("@/lib/agents");
  const agents = listAgents().filter((a) => a.active === 1 && a.feeds_enabled === 1);
  const out: GenerateDigestResult[] = [];
  for (const a of agents) {
    out.push(await generateAgentDigest({ agentSlug: a.slug, ...args }));
  }
  return out;
}
