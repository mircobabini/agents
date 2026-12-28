/**
 * Promote read/deep reading output into AutoMem so the hat agents accumulate
 * recallable insights from what they read — not just SQLite ledger rows.
 *
 * Division of labor:
 *   - agent_reads  = the read ledger (provenance: who read what, when, scores).
 *   - agent_notes  = the full summary/highlight/take text (reader UI).
 *   - AutoMem      = distilled, recallable INSIGHTS only.
 *
 * What we promote:
 *   1. Pass-2 `memories[]` atoms (best keyword-recall shape — named people,
 *      projects, numbers, techniques). Preferred over near-duplicate highlights.
 *   2. Each highlight (skip if near-duplicate of a memory atom already stored).
 *   3. The agent's take (full concise take, not mid-sentence-clipped).
 * NOT the summary — reader-UI material only.
 *
 * Tagging: every memory carries `agent:<slug>` (the canonical recall scope the
 * memory tool uses), `feed`, the source slug, and `feeditem:<id>` so a deeper
 * re-read can supersede the shallower one.
 *
 * Dedup: the reading pipeline is depth-gated (an item is skimmed, then read,
 * then deep — never the same depth twice). When an item deepens we delete the
 * prior `feeditem:<id>` memories for this agent and re-store from the richer
 * pass. Skim writes nothing (no highlights, and its brief is summary-like).
 *
 * Safety: this must NEVER break a read. Every AutoMem call is wrapped, time-
 * bounded, and failures are swallowed (logged, not thrown).
 */
import { autoMemFetch } from "@/lib/tools/helpers";
import { getFeed } from "@/lib/feeds";
import type { DbFeedItem } from "@/lib/feeds";
import type { ReadDepth } from "./reading";

/** Don't promote low-signal reads. Interest is 0-10. */
export const MEMORY_INTEREST_FLOOR = 5.0;

/** Per-call AutoMem timeout — a slow memory store can never stall a read. */
const AUTOMEM_TIMEOUT_MS = 4000;

/**
 * Content budgets (chars). AutoMem prefers ~500 for casual stores, but takes
 * and dense highlights were getting mid-sentence-clipped at 490 once the long
 * `(Source: title — feed — url)` footer ate the budget. Keep atoms tight;
 * give takes room for a full ~600-char voice take + short citation.
 */
export const CONTENT_MAX = {
  /** Pass-2 durable atoms — already prompted to ~100-300 chars. */
  atom: 500,
  /** Highlight text + short source footer. */
  highlight: 700,
  /** Concise take + short source footer (longform stays in agent_notes only). */
  take: 1400,
} as const;

export type PromoteHighlight = {
  text: string;
  category: "quote" | "insight" | "action" | "question";
};

type AutoMemType =
  | "Decision"
  | "Pattern"
  | "Insight"
  | "Preference"
  | "Style"
  | "Habit"
  | "Context";

function categoryToType(category: PromoteHighlight["category"]): AutoMemType {
  switch (category) {
    case "insight":
    case "action":
      return "Insight";
    case "quote":
    case "question":
      return "Context";
  }
}

/** Map a 0-10 interest score to a 0.5-0.9 AutoMem importance. */
function interestToImportance(interest: number): number {
  const clamped = Math.max(0, Math.min(10, interest));
  return Math.round((0.5 + (clamped / 10) * 0.4) * 100) / 100;
}

/** kebab-case source slug from feed title, falling back to the URL host. */
function sourceSlug(feedTitle: string | null, feedUrl: string | null): string {
  const base = (feedTitle || "").trim();
  if (base) {
    const slug = base
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    if (slug) return slug;
  }
  if (feedUrl) {
    try {
      return new URL(feedUrl).hostname.replace(/^www\./, "");
    } catch {
      /* fall through */
    }
  }
  return "feed";
}

/**
 * Pack body + footer under max without mid-word-chopping the body when possible.
 * Footer always wins — better a shorter body than a hanging "… (Source".
 */
export function packContent(body: string, footer: string, max: number): string {
  const b = (body || "").trim();
  const f = (footer || "").trim();
  if (!b) return "";
  if (!f) return b.length <= max ? b : b.slice(0, max).trimEnd();
  const sep = "\n\n";
  const full = `${b}${sep}${f}`;
  if (full.length <= max) return full;
  const room = max - sep.length - f.length;
  if (room < 24) {
    // Footer alone almost fills the budget — keep what body fits, drop footer.
    return b.slice(0, max).trimEnd();
  }
  let clipped = b.slice(0, room).trimEnd();
  // Prefer breaking on whitespace near the end.
  const lastSpace = clipped.lastIndexOf(" ");
  if (lastSpace > Math.min(room - 1, Math.floor(room * 0.5))) {
    clipped = clipped.slice(0, lastSpace).trimEnd();
  }
  return `${clipped}${sep}${f}`;

}

/** Loose near-dup check so we don't store the same fact as atom + highlight. */
function nearDuplicate(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 40 && nb.includes(na)) return true;
  if (nb.length >= 40 && na.includes(nb)) return true;
  // Token Jaccard on shorter strings
  const ta = new Set(na.split(" ").filter((t) => t.length > 2));
  const tb = new Set(nb.split(" ").filter((t) => t.length > 2));
  if (ta.size === 0 || tb.size === 0) return false;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  return union > 0 && inter / union >= 0.82;
}

async function automem(
  path: string,
  options?: RequestInit,
): Promise<unknown | null> {
  try {
    return await autoMemFetch(path, {
      ...options,
      signal: AbortSignal.timeout(AUTOMEM_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
}

/** Delete any existing AutoMem memories for this (agent, feed item). */
async function supersedePrior(
  agentSlug: string,
  feedItemId: number,
  titleHint: string,
): Promise<number> {
  const params = new URLSearchParams();
  params.set("query", titleHint || `feed item ${feedItemId}`);
  params.set("limit", "50");
  params.append("tags", `feeditem:${feedItemId}`);
  const data = (await automem(`/recall?${params}`)) as {
    results?: Array<{ id?: string; memory?: { tags?: string[] } }>;
  } | null;
  const ids = (data?.results || [])
    .filter((r) => r.id && r.memory?.tags?.includes(`agent:${agentSlug}`))
    .map((r) => r.id as string);
  let deleted = 0;
  for (const id of ids) {
    const res = await automem(`/memory/${id}`, { method: "DELETE" });
    if (res !== null) deleted++;
  }
  return deleted;
}

async function storeOne(args: {
  content: string;
  type: AutoMemType;
  tags: string[];
  importance: number;
}): Promise<boolean> {
  const data = (await automem("/memory", {
    method: "POST",
    body: JSON.stringify({
      content: args.content,
      type: args.type,
      tags: args.tags,
      importance: args.importance,
      confidence: 0.9,
    }),
  })) as { memory_id?: string } | null;
  return Boolean(data?.memory_id);
}

/**
 * Promote one read/deep pass into AutoMem. Returns counts for logging.
 * Never throws.
 */
export async function promoteReadToMemory(args: {
  agentSlug: string;
  item: DbFeedItem;
  depth: ReadDepth;
  interest: number;
  highlights: PromoteHighlight[];
  take: string;
  /** Pass-2 durable atoms (0-3). Preferred AutoMem shape when present. */
  memories?: string[];
}): Promise<{ stored: number; superseded: number; skipped?: string }> {
  const { agentSlug, item, depth, interest, highlights, take } = args;
  const memories = (args.memories || []).map((m) => m.trim()).filter(Boolean);

  // Skim never promotes (no highlights; brief is summary-like).
  if (depth === "skim") return { stored: 0, superseded: 0, skipped: "skim" };
  if (interest < MEMORY_INTEREST_FLOOR) {
    return { stored: 0, superseded: 0, skipped: "below-floor" };
  }

  const feed = getFeed(item.feed_id);
  const feedTitle = feed?.title ?? null;
  const src = sourceSlug(feedTitle, feed?.url ?? null);
  const importance = interestToImportance(interest);
  const baseTags = [
    "feed",
    `agent:${agentSlug.toLowerCase()}`,
    `feeditem:${item.id}`,
    src,
  ];
  // Compact citation so it doesn't eat the content budget (old long
  // "title — feed — url" footers were clipping takes mid-sentence at 490).
  const shortCite = item.url || item.title || "feed";
  const sourceFooter = `(Source: ${shortCite})`;
  const takeFooter = `(My take on: ${shortCite})`;

  // Supersede any shallower memories for this item before re-storing.
  const superseded = await supersedePrior(
    agentSlug,
    item.id,
    item.title || "",
  );

  let stored = 0;
  const storedBodies: string[] = [];

  // 1) Durable atoms first — best keyword-recall shape.
  for (const atom of memories.slice(0, 3)) {
    if (storedBodies.some((s) => nearDuplicate(s, atom))) continue;
    const content = packContent(atom, sourceFooter, CONTENT_MAX.atom);
    if (!content) continue;
    const ok = await storeOne({
      content,
      type: "Insight",
      tags: [...baseTags, "memory-atom"],
      importance: Math.min(0.9, importance + 0.02),
    });
    if (ok) {
      stored++;
      storedBodies.push(atom);
    }
  }

  // 2) Highlights — skip near-dups of atoms already stored.
  for (const h of highlights) {
    const text = (h.text || "").trim();
    if (!text) continue;
    if (storedBodies.some((s) => nearDuplicate(s, text))) continue;
    const content = packContent(text, sourceFooter, CONTENT_MAX.highlight);
    const ok = await storeOne({
      content,
      type: categoryToType(h.category),
      tags: [...baseTags, "highlight", h.category],
      importance,
    });
    if (ok) {
      stored++;
      storedBodies.push(text);
    }
  }

  // 3) Take — full concise take, not a 490-char stump.
  const takeText = (take || "").trim();
  if (takeText) {
    const content = packContent(takeText, takeFooter, CONTENT_MAX.take);
    const ok = await storeOne({
      content,
      type: "Insight",
      tags: [...baseTags, "take"],
      importance,
    });
    if (ok) stored++;
  }

  return { stored, superseded };
}
