/**
 * Pure helpers for digest posts: candidate blocks, prompt assembly, model
 * output parsing, source checks, and markdown/frontmatter rendering.
 */

import yaml from "js-yaml";
import { normalizeItemUrl } from "@/lib/feed-url";
import { briefingFeaturedBounds, type DigestPostConfig, type DigestStylePreset } from "./digest-config";

export type DigestCandidate = {
  feedItemId: number;
  url: string;
  urlNorm: string;
  title: string | null;
  feedTitle: string | null;
  publishedAt: string | null;
  interestScore: number | null;
  surpriseScore: number | null;
  depth: "skim" | "read" | "deep";
  firstReadAt: string;
  lastReadAt: string;
  summary: string | null;
  take: string | null;
  brief: string | null;
  highlights: string[];
  /** Image URLs found in the item's stored body, best first. */
  images: string[];
  /** Canonical watch URL when the item is a YouTube video. */
  videoUrl: string | null;
};

export type DigestTheme = { label: string; readCount: number };

export type DigestRecentItem = {
  url: string;
  title: string | null;
  feedTitle: string | null;
  featuredAt: string;
};

// ─── Dates ───

/** SQLite datetime('now') format, which agent_reads.read_at uses. */
export function toSqliteDate(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

export function sqliteDateToMs(value: string): number {
  return Date.parse(`${value.replace(" ", "T")}Z`);
}

function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "longOffset",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const offsetRaw = get("timeZoneName").replace(/^GMT/, "");
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    time: `${get("hour")}:${get("minute")}:${get("second")}`,
    offset: offsetRaw ? offsetRaw : "+00:00",
  };
}

/** YYYY-MM-DD in the given zone. */
export function zonedDate(date: Date, timeZone: string): string {
  return zonedParts(date, timeZone).date;
}

/** ISO 8601 with the zone's UTC offset, e.g. 2026-09-18T10:00:01-04:00. */
export function zonedIso(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${p.date}T${p.time}${p.offset}`;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9,
  september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function dateFromUrl(url: string): string | null {
  const numeric = url.match(/\/(20\d{2})\/(\d{1,2})\/(\d{1,2})(?:\/|$)/);
  if (numeric) {
    return `${numeric[1]}-${numeric[2].padStart(2, "0")}-${numeric[3].padStart(2, "0")}`;
  }
  const named = url.match(/\/(20\d{2})\/([A-Za-z]{3,9})\/(\d{1,2})(?:\/|$)/);
  const month = named ? MONTHS[named[2].toLowerCase()] : undefined;
  if (named && month) {
    return `${named[1]}-${String(month).padStart(2, "0")}-${named[3].padStart(2, "0")}`;
  }
  return null;
}

function ymd(value: string | null): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return String(value).match(/(20\d{2}-\d{2}-\d{2})/)?.[1] ?? null;
}

/** Older of the feed date and a date in the URL path; feeds re-date on recirculation. */
export function publishedDate(candidate: Pick<DigestCandidate, "publishedAt" | "url">): string | null {
  const fromFeed = ymd(candidate.publishedAt);
  const fromUrl = dateFromUrl(candidate.url);
  if (fromFeed && fromUrl) return fromFeed < fromUrl ? fromFeed : fromUrl;
  return fromFeed || fromUrl;
}

export function staleness(published: string | null, now: Date): { days: number | null; label: string } {
  if (!published) return { days: null, label: "unknown" };
  const then = Date.parse(`${published}T00:00:00Z`);
  if (Number.isNaN(then)) return { days: null, label: "unknown" };
  const days = Math.max(0, Math.floor((now.getTime() - then) / 86_400_000));
  return { days, label: days < 21 ? "fresh" : days < 60 ? "aging" : "old" };
}

// ─── Prompt ───

const PRESET_STYLE: Record<DigestStylePreset, string> = {
  notes: `Write a short curated reading-notes post: the best few things you read recently, each with your take.

Structure:
1. Opening (2-4 sentences): what you noticed across these reads. A lens, not a list recap.
2. Items: for each pick, an h2 heading that is the linked headline (\`## [Headline](url)\`), then a 1-2 sentence factual summary, then "Why it matters:" in your voice, drawn from your take.
3. For up to three standout items, add one pull quote as a markdown blockquote, copied verbatim from that item's Highlights. Never invent a quote.

Rules:
- Commentary is the product; summaries are commodity. Be specific and opinionated.
- Skip items that are news without insight, even if they scored high.
- Old + time-sensitive (launches, model reviews, company news) -> skip. Old + evergreen -> keep, with the year in the heading.
- Short posts are fine. Do not pad.`,
  digest: `Write a reading digest covering this window: a roundup of what you read and what it added up to.

Structure:
1. Opening paragraph: the through-line of the window. What kept coming up, what shifted.
2. Two to four themed sections, each an h2 theme heading (\`## Theme\`), followed by the items in that theme. Each item is an h3 linked headline (\`### [Headline](url)\`) with 2-3 sentences: what it is and your take on it.
3. Close with a short "What I'm watching" paragraph on the interests that grew this window.

Rules:
- Group by real themes from the reads; do not force a category per item.
- Your takes should be pointed and specific, not generic praise.
- Fewer strong items beat many thin ones.`,
  briefing: `Write a briefing post: in-depth analysis on your top featured reads, followed by a bulleted list of other interesting reads at the bottom.

Structure:
1. Opening (2-4 sentences): the thread or tension across the featured reads. A lens, not a list recap.
2. Featured reads: for each lead pick, an h2 heading that is the linked headline (\`## [Headline](url)\`), then a 1-2 sentence factual summary, then "Why it matters:" in your voice, drawn from your take. Add one verbatim pull quote as a markdown blockquote from that item's Highlights when a line earns it.
3. Other interesting reads (\`## Also worth reading\`): at the bottom, list additional candidates worth flagging as bullets, one line each: \`- [Headline](url) — one concise sentence on what it is or why it's worth a look.\` Do not repeat any featured item here. Omit this section if no other candidates earn a spot.

Rules:
- Put your sharpest commentary on the featured picks; keep the bottom list tight at one sentence per link.
- Skip items that are news without insight, even if they scored high.
- Old + time-sensitive (launches, model reviews, company news) -> skip. Old + evergreen -> keep, with the year in the heading.
- Short posts are fine. Do not pad.`,
};

// ─── Media ───

const MAX_CANDIDATE_IMAGES = 4;
const SKIP_IMAGE_RE =
  /gravatar\.com|\/avatars?\/|\/emoji|emoji\.|\blogo|\bicon|favicon|badge|\bpixel\b|1x1|spacer|tracking|\/size\/w(?:[1-3]\d{2}|\d{2})\/|\.svg(?:$|\?)/i;

function safeHostname(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function youtubeVideoId(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^(www|m)\./, "");
    if (host === "youtu.be") return u.pathname.slice(1).split("/")[0] || null;
    if (host === "youtube.com" || host === "youtube-nocookie.com") {
      const v = u.searchParams.get("v");
      if (v) return v;
      return u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{6,})/)?.[1] ?? null;
    }
  } catch {
    // not a URL
  }
  return null;
}

export function youtubeWatchUrl(url: string): string | null {
  const id = youtubeVideoId(url);
  return id ? `https://www.youtube.com/watch?v=${id}` : null;
}

/** Content images from an item's stored markdown/HTML body: no avatars, logos, icons, or thumbnails. */
export function extractImages(body: string | null, baseUrl: string): string[] {
  if (!body) return [];
  const found: string[] = [];
  for (const m of body.matchAll(/!\[[^\]]*\]\(\s*<?(\S+?)>?(?:\s+"[^"]*")?\s*\)/g)) found.push(m[1]);
  for (const m of body.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)) found.push(m[1]);
  const out: string[] = [];
  for (const raw of found) {
    let abs: string;
    try {
      abs = new URL(raw.replaceAll("&amp;", "&"), baseUrl).href;
    } catch {
      continue;
    }
    if (!/^https?:\/\//.test(abs) || SKIP_IMAGE_RE.test(abs) || out.includes(abs)) continue;
    out.push(abs);
    if (out.length >= MAX_CANDIDATE_IMAGES) break;
  }
  return out;
}

const IMAGE_MD_RE = /!\[([^\]]*)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g;

/** Remove embedded images and bare video lines whose URL no candidate supplied. */
export function dropUnlistedMedia(
  body: string,
  candidates: DigestCandidate[],
): { body: string; dropped: string[] } {
  const images = new Set(candidates.flatMap((c) => c.images));
  const videos = new Set(
    candidates.map((c) => (c.videoUrl ? youtubeVideoId(c.videoUrl) : null)).filter(Boolean) as string[],
  );
  const dropped: string[] = [];
  const lines = body.split("\n").flatMap((line) => {
    const bare = line.trim();
    const videoId = /^https?:\/\/\S+$/.test(bare) ? youtubeVideoId(bare) : null;
    if (videoId && !videos.has(videoId)) {
      dropped.push(bare);
      return [];
    }
    const next = line.replace(IMAGE_MD_RE, (match, _alt, url: string) => {
      if (images.has(url)) return match;
      dropped.push(url);
      return "";
    });
    return next.trim() || !line.trim() ? [next] : [];
  });
  return { body: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), dropped };
}

export function formatCandidateBlock(c: DigestCandidate, now: Date): string {
  const published = publishedDate(c);
  const age = staleness(published, now);
  const lines = [
    `### ${c.title || "Untitled"}`,
    `URL: ${c.url}`,
    `Source: ${c.feedTitle || "unknown"}`,
    `Interest: ${c.interestScore ?? "?"} | Depth: ${c.depth}`,
    `Published: ${published || "unknown"} (${age.days == null ? "age unknown" : `${age.days} days, ${age.label}`})`,
    `Read: ${c.lastReadAt.slice(0, 10)}`,
  ];
  const summary = (c.summary || "").replace(/\s+/g, " ").trim();
  if (summary) lines.push(`Summary: ${summary}`);
  const take = (c.take || c.brief || "").trim();
  if (take) lines.push(`Your take: ${take}`);
  if (c.highlights.length) {
    lines.push("Highlights:");
    for (const h of c.highlights.slice(0, 4)) lines.push(`> ${h.replace(/\s+/g, " ").trim()}`);
  }
  if (c.videoUrl) lines.push(`Video: ${c.videoUrl}`);
  if (c.images.length) {
    lines.push("Images:");
    for (const img of c.images) lines.push(`- ${img}`);
  }
  return lines.join("\n");
}

export function buildDigestPrompt(args: {
  config: DigestPostConfig;
  agentName: string;
  voice: Array<{ file: string; content: string }>;
  styleGuide: string | null;
  candidates: DigestCandidate[];
  themes: DigestTheme[];
  recentTitles: string[];
  recentItems?: DigestRecentItem[];
  windowStart: Date;
  now: Date;
}): string {
  const { config } = args;
  const tz = config.output.timezone;
  const sections: string[] = [];
  sections.push(
    `You are ${args.agentName}. You are writing "${config.name}", a post built from your own reading history. Write in your own voice.`,
  );
  for (const v of args.voice) {
    sections.push(`## Your ${v.file}\n\n${v.content.trim()}`);
  }
  sections.push(`## Style\n\n${(args.styleGuide ?? PRESET_STYLE[config.style.preset]).trim()}`);
  if (config.style.instructions?.trim()) {
    sections.push(`## Additional instructions\n\n${config.style.instructions.trim()}`);
  }
  const prefix = config.output.titlePrefix ? ` It must start with "${config.output.titlePrefix}".` : "";
  const isBriefing = config.style.preset === "briefing";
  const itemRules = (() => {
    if (!isBriefing) {
      return `- Feature between ${config.style.minItems} and ${config.style.maxItems} items, choosing only from the candidates below.
- Every featured item gets its own heading that links its exact URL from the candidate list, e.g. \`## [Headline](url)\`.`;
    }
    const { min: featMin, max: featMax } = briefingFeaturedBounds(config.style);
    const featRange = featMin === featMax ? `${featMin}` : `between ${featMin} and ${featMax}`;
    return `- Write full analysis sections for ${featRange} lead items, each with its own heading linking its exact URL from the candidate list, e.g. \`## [Headline](url)\`.
- Below the lead sections, list other interesting candidates (if any remain) in a bulleted list (e.g. \`## Also worth reading\`), one line per item: \`- [Headline](url) — one sentence in your voice.\` Do not repeat any lead item in this list.
- Across lead sections and bulleted reads combined, cover between ${config.style.minItems} and ${config.style.maxItems} distinct items, choosing only from the candidates below.`;
  })();
  sections.push(`## Output format (required)

Return ONLY the post, no preamble and no code fences, in exactly this shape:

---
title: "A specific, non-generic title"
summary: "One-sentence hook for this post."
tags: [topic-one, topic-two]
---
<markdown body>

- The title is plain text, under 80 characters.${prefix}
- Tags: 2-5 lowercase topic slugs.
- Do not put an h1 in the body; the title is the h1.
${itemRules}
- Never link a URL that is not in the candidate list, and never invent sources, quotes, or facts.${
    config.style.media
      ? `
- Media: under an item's heading you may embed that candidate's media. An image goes on its own line as \`![what it shows](image-url)\`, using a URL from that candidate's Images list. A video embeds as its Video URL alone on its own line. Use only media listed for that same candidate; anything else is removed.`
      : ""
  }`);
  if (args.recentTitles.length) {
    sections.push(
      `## Your recent post titles (do not repeat their angle)\n\n${args.recentTitles.map((t) => `- ${t}`).join("\n")}`,
    );
  }
  if (args.recentItems?.length) {
    sections.push(
      `## Recently featured (cooldown)\n\nYou featured these in recent posts. Don't feature the same artist, maker, or author again while they're on this list; they drop off as you publish more. A multi-author publication can come back with a piece about someone else.\n\n${args.recentItems
        .map((i) => {
          const source = [i.feedTitle, safeHostname(i.url)].filter(Boolean).join(", ");
          return `- ${i.title || i.url} (${source}; ${zonedDate(new Date(sqliteDateToMs(i.featuredAt)), tz)})`;
        })
        .join("\n")}`,
    );
  }
  if (args.themes.length) {
    sections.push(
      `## Recurring topics in this window\n\n${args.themes.map((t) => `- ${t.label} (${t.readCount} reads)`).join("\n")}`,
    );
  }
  sections.push(
    `## Candidates (${args.candidates.length}, read ${zonedDate(args.windowStart, tz)} to ${zonedDate(args.now, tz)}, best first)\n\n${args.candidates
      .map((c) => formatCandidateBlock(c, args.now))
      .join("\n\n")}`,
  );
  return sections.join("\n\n");
}

// ─── Model output ───

export type ParsedPost = {
  title: string;
  summary: string;
  tags: string[];
  body: string;
};

function stripFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```[a-z]*\n([\s\S]*?)\n```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function firstSentence(body: string): string {
  const prose = body
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#") && !l.startsWith(">") && !l.startsWith("<"));
  if (!prose) return "";
  const plain = prose.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, "");
  const sentence = plain.match(/^(.+?[.!?])(\s|$)/)?.[1] ?? plain;
  return sentence.slice(0, 200);
}

function slugTag(tag: string): string {
  return tag.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** Split model output into frontmatter fields + body; missing fields fall back. */
export function parsePostOutput(text: string, fallbackTitle: string): ParsedPost {
  const source = stripFence(text).replace(/\r\n?/g, "\n");
  let meta: Record<string, unknown> = {};
  let body = source;
  const fm = source.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (fm) {
    try {
      const loaded = yaml.load(fm[1]);
      if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
        meta = loaded as Record<string, unknown>;
      }
    } catch {}
    body = fm[2];
  }
  body = body.replace(/^\s*#\s+[^\n]*\n/, "").trim();
  const title =
    typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : fallbackTitle;
  const summary =
    typeof meta.summary === "string" && meta.summary.trim()
      ? meta.summary.trim()
      : firstSentence(body);
  const tags = Array.isArray(meta.tags)
    ? meta.tags.filter((t): t is string => typeof t === "string").map(slugTag).filter(Boolean)
    : [];
  return { title, summary, tags, body };
}

const LINK_RE = /\[([^\]]*)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g;
const BULLET_LINK_RE =
  /^\s*[-*+]\s+(?:[*_]{1,2}\s*)?\[([^\]]*)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/;

function isBulletContinuation(line: string): boolean {
  return /^\s{2,}\S/.test(line) && !/^\s*[-*+]\s+/.test(line);
}

function bulletLeadUrl(line: string): string | null {
  return line.match(BULLET_LINK_RE)?.[2] ?? null;
}

function headingLevel(line: string): number {
  return line.match(/^(#{1,6})\s/)?.[1].length ?? 0;
}

function headingUrls(line: string): string[] {
  return [...line.matchAll(LINK_RE)].map((m) => m[2]);
}

/** Number of linked h2/h3 item sections and all URLs linked in their headings. */
export function featuredSections(body: string): { count: number; urls: string[] } {
  let count = 0;
  const urls: string[] = [];
  for (const line of body.split("\n")) {
    const level = headingLevel(line);
    if (level === 2 || level === 3) {
      const found = headingUrls(line);
      if (found.length) {
        count += 1;
        urls.push(...found);
      }
    }
  }
  return { count, urls };
}

/** Drop unlinked h2/h3 headings left with no content before the next same-or-higher heading. */
function pruneEmptyHeadings(lines: string[]): string[] {
  const out: string[] = [];
  let nextLevel = 0;
  let nextIsBoundary = true;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) {
      out.push(line);
      continue;
    }
    const level = headingLevel(line);
    const empty = nextIsBoundary || (nextLevel > 0 && nextLevel <= level);
    if ((level === 2 || level === 3) && headingUrls(line).length === 0 && empty) continue;
    out.push(line);
    nextLevel = level;
    nextIsBoundary = isRule(line);
  }
  return out.reverse();
}

function isRule(line: string): boolean {
  return /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

/** Keep or drop each h2/h3 linked item section; a section runs to the next h1-h3 or rule. */
function filterItemSections(
  body: string,
  keep: (urls: string[]) => boolean,
): { body: string; removed: string[] } {
  const out: string[] = [];
  const removed: string[] = [];
  let skipping = false;
  for (const line of body.split("\n")) {
    const level = headingLevel(line);
    if ((level >= 1 && level <= 3) || isRule(line)) {
      skipping = false;
      const urls = level === 2 || level === 3 ? headingUrls(line) : [];
      if (urls.length && !keep(urls)) {
        skipping = true;
        removed.push(urls[0]);
        continue;
      }
    }
    if (!skipping) out.push(line);
  }
  return { body: pruneEmptyHeadings(out).join("\n").replace(/\n{3,}/g, "\n\n").trim(), removed };
}

/** Drop h2/h3 item sections (and optionally link-list bullets) whose URL is outside the candidate set. */
export function dropUnsourcedItems(
  body: string,
  validNorms: Set<string>,
  opts: { includeBullets?: boolean } = {},
): { body: string; dropped: string[] } {
  const { body: afterSections, removed } = filterItemSections(body, (urls) =>
    urls.some((u) => validNorms.has(normalizeItemUrl(u))),
  );
  if (!opts.includeBullets) return { body: afterSections, dropped: removed };
  const out: string[] = [];
  const dropped = [...removed];
  let skippingBullet = false;
  for (const line of afterSections.split("\n")) {
    if (skippingBullet) {
      if (isBulletContinuation(line)) continue;
      skippingBullet = false;
    }
    const url = bulletLeadUrl(line);
    if (url && !validNorms.has(normalizeItemUrl(url))) {
      dropped.push(url);
      skippingBullet = true;
      continue;
    }
    out.push(line);
  }
  return { body: pruneEmptyHeadings(out).join("\n").replace(/\n{3,}/g, "\n\n").trim(), dropped };
}

/** Keep the first `max` item sections, in body order; later item sections are removed. */
export function limitItemSections(body: string, max: number): { body: string; trimmed: string[] } {
  let kept = 0;
  const { body: out, removed } = filterItemSections(body, () => ++kept <= max);
  return { body: out, trimmed: removed };
}

/** Dedupe link-list bullets against featured sections (and each other) and cap remaining bullets at `maxBullets`. */
export function limitBriefingBullets(
  body: string,
  featuredNorms: Set<string>,
  maxBullets: number,
): { body: string; trimmed: string[]; deduped: string[] } {
  const out: string[] = [];
  const trimmed: string[] = [];
  const deduped: string[] = [];
  const seenBullets = new Set<string>();
  let skippingBullet = false;
  for (const line of body.split("\n")) {
    if (skippingBullet) {
      if (isBulletContinuation(line)) continue;
      skippingBullet = false;
    }
    const url = bulletLeadUrl(line);
    if (url) {
      const norm = normalizeItemUrl(url);
      if (featuredNorms.has(norm) || seenBullets.has(norm)) {
        deduped.push(url);
        skippingBullet = true;
        continue;
      }
      if (seenBullets.size >= maxBullets) {
        trimmed.push(url);
        skippingBullet = true;
        continue;
      }
      seenBullets.add(norm);
    }
    out.push(line);
  }
  return {
    body: pruneEmptyHeadings(out).join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    trimmed,
    deduped,
  };
}

/** Candidates the body actually links, in first-mention order. */
export function linkedCandidates(body: string, candidates: DigestCandidate[]): DigestCandidate[] {
  const byNorm = new Map(candidates.map((c) => [c.urlNorm, c]));
  const seen = new Set<string>();
  const out: DigestCandidate[] = [];
  for (const m of body.matchAll(LINK_RE)) {
    const c = byNorm.get(normalizeItemUrl(m[2]));
    if (c && !seen.has(c.urlNorm)) {
      seen.add(c.urlNorm);
      out.push(c);
    }
  }
  return out;
}

// ─── Rendering ───

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80)
      .replace(/-$/, "") || "post"
  );
}

export function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => vars[key] ?? whole);
}

// Raw HTML/JSX tags, HTML comments, `<https://…>` autolinks, and ESM lines, none of which MDX accepts in prose.
const MDX_TAG_RE = /(?<!\\)<\/?[A-Za-z][\w.:-]*(?:\s[^<>]*)?\/?>/g;
const MDX_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
const MDX_AUTOLINK_RE = /<(https?:\/\/[^\s<>]+)>/g;
const MDX_ESM_RE = /^[ \t]*(?:import|export)\b/;

/** Strip tags/comments, unwrap autolinks, and backslash-escape `{`, `}`, `<` in prose. */
function cleanMdxProse(text: string): string {
  const stripped = text.replace(MDX_COMMENT_RE, "").replace(MDX_AUTOLINK_RE, "$1").replace(MDX_TAG_RE, "");
  let out = "";
  for (let i = 0; i < stripped.length; i++) {
    if (stripped[i] === "\\" && i + 1 < stripped.length) {
      out += stripped.slice(i, i + 2);
      i += 1;
    } else {
      out += "{}<".includes(stripped[i]) ? `\\${stripped[i]}` : stripped[i];
    }
  }
  return out;
}

/** Drop top-level import/export lines (MDX ESM) outside fenced code. */
function dropMdxEsmLines(body: string): string {
  let fence: string | null = null;
  return body
    .split("\n")
    .filter((line) => {
      const marker = /^(```|~~~)/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker === fence) fence = null;
        return true;
      }
      return fence !== null || !MDX_ESM_RE.test(line);
    })
    .join("\n");
}

/** Make model prose safe for MDX: no ESM, raw HTML/JSX, or expressions outside code. */
export function sanitizeMdx(input: string): string {
  const body = dropMdxEsmLines(input);
  let out = "";
  let prose = "";
  const flush = () => {
    out += cleanMdxProse(prose);
    prose = "";
  };
  let i = 0;
  while (i < body.length) {
    if ((body.startsWith("```", i) || body.startsWith("~~~", i)) && (i === 0 || body[i - 1] === "\n")) {
      const fence = body.slice(i, i + 3);
      const closeAt = body.indexOf(`\n${fence}`, i + 3);
      let end = body.length;
      if (closeAt !== -1) {
        const nl = body.indexOf("\n", closeAt + 1 + fence.length);
        end = nl === -1 ? body.length : nl;
      }
      flush();
      out += body.slice(i, end);
      i = end;
      continue;
    }
    if (body[i] === "`") {
      const close = body.indexOf("`", i + 1);
      const end = close === -1 ? body.length : close + 1;
      flush();
      out += body.slice(i, end);
      i = end;
      continue;
    }
    prose += body[i];
    i += 1;
  }
  flush();
  return out;
}

export function renderPostFile(args: {
  frontmatter: Record<string, unknown>;
  body: string;
  mdx: boolean;
}): string {
  const fm = yaml
    .dump(args.frontmatter, { lineWidth: -1, flowLevel: 1, quotingType: '"', noRefs: true })
    .trimEnd();
  const body = args.mdx ? sanitizeMdx(args.body) : args.body;
  return `---\n${fm}\n---\n\n${body.trim()}\n`;
}

export function buildFrontmatter(args: {
  config: DigestPostConfig;
  parsed: ParsedPost;
  now: Date;
  sources: string[];
}): Record<string, unknown> {
  const { config, parsed } = args;
  const tags = [...new Set([...config.output.tags, ...parsed.tags])];
  return {
    title: parsed.title,
    date: zonedIso(args.now, config.output.timezone),
    type: config.output.type ?? config.stream,
    author: config.output.author ?? config.agentSlug,
    tags,
    summary: parsed.summary,
    ...config.output.frontmatter,
    agent: config.agentSlug,
    stream: config.stream,
    sources: args.sources,
  };
}

export function ensureTitlePrefix(title: string, prefix: string | undefined): string {
  if (!prefix) return title;
  return title.startsWith(prefix) ? title : `${prefix}${title}`;
}
