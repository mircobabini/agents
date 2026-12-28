/**
 * Per-agent INTERESTS.md — a map of what the agent is curious about,
 * what it keeps coming back to, and where it's headed. It lives under the
 * agent's context directory and is refreshed by an LLM pass over recent reads.
 *
 * File: <dataDir>/context/agents/<slug>/INTERESTS.md
 *
 * Consumers:
 *   - Agent chat tools (read_my_interests / update_my_interests)
 *   - Cross-agent subscription suggestions (planned)
 *
 * The refresh pass is LLM-driven so we don't lose the agent's voice.
 * Source signal: recent agent_reads (briefs + interest scores), plus the
 * latest weekly digest (lib/agent-digest.ts) when one exists and is <=14d
 * old — its pre-clustered themes/emerging-interests save the LLM from
 * re-deriving the same signal from scratch. Future passes can layer in
 * conversation messages + AutoMem entries.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateText } from "ai";

import { appConfig } from "@/config/app";
import { getAgent } from "@/lib/agents";
import { getLanguageModel } from "@/lib/providers";
import { getAutoTierModel } from "@/lib/models";
import { searchAgentReads } from "@/lib/feeds";
import { getLatestAgentDigestFile } from "@/lib/agent-digest";

const INTERESTS_FILENAME = "INTERESTS.md";
const INTERESTS_MAX_BYTES = 20_000;
const REFRESH_MIN_AGE_DAYS = 7;

export function getAgentInterestsPath(agentSlug: string): string {
  return join(appConfig.paths.dataDir, "context", "agents", agentSlug, INTERESTS_FILENAME);
}

export function loadAgentInterests(agentSlug: string): string | null {
  const path = getAgentInterestsPath(agentSlug);
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf-8");
}

export function getAgentInterestsMeta(
  agentSlug: string,
): { path: string; exists: boolean; bytes: number; modified_at: string | null } {
  const path = getAgentInterestsPath(agentSlug);
  if (!existsSync(path)) return { path, exists: false, bytes: 0, modified_at: null };
  const stat = statSync(path);
  return {
    path,
    exists: true,
    bytes: stat.size,
    modified_at: stat.mtime.toISOString(),
  };
}

export type SaveAgentInterestsResult = {
  ok: boolean;
  path: string;
  bytes: number;
  modified_at: string;
  error?: string;
};

export function saveAgentInterests(
  agentSlug: string,
  content: string,
): SaveAgentInterestsResult {
  const agent = getAgent(agentSlug);
  if (!agent) {
    return {
      ok: false,
      path: "",
      bytes: 0,
      modified_at: new Date().toISOString(),
      error: `Unknown agent: ${agentSlug}`,
    };
  }
  const path = getAgentInterestsPath(agentSlug);
  const dir = join(appConfig.paths.dataDir, "context", "agents", agentSlug);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  // Guard against runaway expansion — INTERESTS.md is a focused doc, not
  // a journal. Capped at INTERESTS_MAX_BYTES; the LLM refresh stays well
  // under that, and hand edits are trimmed silently above the cap.
  const trimmed =
    content.length > INTERESTS_MAX_BYTES ? content.slice(0, INTERESTS_MAX_BYTES) : content;
  writeFileSync(path, trimmed, "utf-8");
  const stat = statSync(path);
  return {
    ok: true,
    path,
    bytes: stat.size,
    modified_at: stat.mtime.toISOString(),
  };
}

export type RefreshAgentInterestsResult = {
  ok: boolean;
  agentSlug: string;
  status: "refreshed" | "fresh" | "skipped" | "error";
  reason?: string;
  path?: string;
  bytes?: number;
  previousBytes?: number;
  readsConsidered?: number;
  error?: string;
};

/**
 * Re-derive INTERESTS.md from the last 30 days of the agent's reading
 * history. Idempotent and freshness-gated: re-runs only if the file is
 * missing or older than REFRESH_MIN_AGE_DAYS, unless `force` is set.
 */
export async function refreshAgentInterests(args: {
  agentSlug: string;
  force?: boolean;
  windowDays?: number;
}): Promise<RefreshAgentInterestsResult> {
  const { agentSlug, force } = args;
  const windowDays = args.windowDays ?? 30;

  const agent = getAgent(agentSlug);
  if (!agent) {
    return { ok: false, agentSlug, status: "error", error: `Unknown agent: ${agentSlug}` };
  }
  if (!agent.active) {
    return { ok: false, agentSlug, status: "skipped", reason: "agent inactive" };
  }

  const path = getAgentInterestsPath(agentSlug);
  const previous = existsSync(path) ? readFileSync(path, "utf-8") : "";
  if (!force && previous && existsSync(path)) {
    const ageMs = Date.now() - statSync(path).mtimeMs;
    const ageDays = ageMs / (1000 * 60 * 60 * 24);
    if (ageDays < REFRESH_MIN_AGE_DAYS) {
      return {
        ok: true,
        agentSlug,
        status: "fresh",
        reason: `Last refresh ${ageDays.toFixed(1)}d ago (<${REFRESH_MIN_AGE_DAYS}d threshold)`,
        path,
        bytes: previous.length,
      };
    }
  }

  const reads = searchAgentReads({
    agentSlug,
    sinceDays: windowDays,
    limit: 100,
  });
  if (reads.length === 0 && !previous) {
    return {
      ok: false,
      agentSlug,
      status: "skipped",
      reason: "no reads in window and no prior INTERESTS.md to evolve",
    };
  }

  const identity = loadAgentText(agentSlug, "identity.md");
  const soul = loadAgentText(agentSlug, "soul.md");

  const readsSummary = reads
    .map((r) => {
      const score = r.interest_score != null ? `★${r.interest_score.toFixed(1)} ` : "";
      const depth = r.read_mode;
      const title = (r.item_title || r.item_url).slice(0, 110);
      const brief = r.brief ? ` — ${r.brief.slice(0, 280)}` : "";
      const src = r.feed_title ? ` (${r.feed_title})` : "";
      return `- ${score}[${depth}] ${title}${src}${brief}`;
    })
    .join("\n");

  // Weekly digest (lib/agent-digest.ts) is an optional extra signal — its
  // "top themes" / "emerging interests" sections are already a distilled
  // pass over the same agent_reads, so feed it in when reasonably fresh
  // (<=14d) instead of making the LLM re-derive themes from scratch.
  const digestExcerpt = loadFreshDigestExcerpt(agentSlug);

  const prompt = buildRefreshPrompt({
    agentName: agent.name,
    identity,
    soul,
    previous,
    readsSummary,
    digestExcerpt,
    windowDays,
    readCount: reads.length,
  });

  try {
    const model = await getLanguageModel(getAutoTierModel("mid"));
    const { text } = await generateText({
      model,
      prompt,
    });
    const cleaned = text.trim();
    if (!cleaned) {
      return { ok: false, agentSlug, status: "error", error: "LLM returned empty INTERESTS" };
    }
    const save = saveAgentInterests(agentSlug, cleaned);
    if (!save.ok) {
      return { ok: false, agentSlug, status: "error", error: save.error || "save failed" };
    }
    return {
      ok: true,
      agentSlug,
      status: "refreshed",
      path: save.path,
      bytes: save.bytes,
      previousBytes: previous.length,
      readsConsidered: reads.length,
    };
  } catch (e) {
    return {
      ok: false,
      agentSlug,
      status: "error",
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

function loadAgentText(agentSlug: string, filename: string): string {
  const path = join(appConfig.paths.dataDir, "context", "agents", agentSlug, filename);
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf-8");
}

const DIGEST_STALE_DAYS = 14;

/** Latest weekly digest content, or "" if none exists or it's older than DIGEST_STALE_DAYS. */
function loadFreshDigestExcerpt(agentSlug: string): string {
  const latest = getLatestAgentDigestFile(agentSlug);
  if (!latest) return "";
  const ageDays = (Date.now() - new Date(latest.modified_at).getTime()) / (1000 * 60 * 60 * 24);
  if (ageDays > DIGEST_STALE_DAYS) return "";
  return latest.content;
}

function buildRefreshPrompt(args: {
  agentName: string;
  identity: string;
  soul: string;
  previous: string;
  readsSummary: string;
  digestExcerpt: string;
  windowDays: number;
  readCount: number;
}): string {
  return `You are ${args.agentName}. You're writing your own INTERESTS.md — a focused map of what genuinely fascinates you. Not a project tracker. Not a CV. A working document that downstream systems (feed recommenders, weekly digests, content scorers) use to figure out what to send your way.

YOUR IDENTITY:
${args.identity}

YOUR SOUL:
${args.soul}

${
  args.previous
    ? `YOUR CURRENT INTERESTS.md (evolve this — don't replace wholesale unless your reading shows a real shift):

${args.previous}

`
    : "You don't have an INTERESTS.md yet. Write a fresh one based on the reads below and your identity above.\n\n"
}LAST ${args.windowDays} DAYS OF YOUR READING (${args.readCount} entries, your own briefs and scores):

${args.readsSummary || "(no reads in the window)"}
${
  args.digestExcerpt
    ? `\nYOUR MOST RECENT WEEKLY DIGEST (already-clustered themes + standouts + emerging interests — use this to sanity-check "Current Curiosities" rather than re-deriving from raw reads):\n\n${args.digestExcerpt}\n`
    : ""
}
Write the new INTERESTS.md as a markdown document with these sections:

# <Your name>'s Interests

(One opening paragraph — what this doc is, in your voice.)

Last updated: ${new Date().toISOString().slice(0, 10)}

## What I Keep Coming Back To

(Grouped themes — 3-6 H3 subsections like "### Theme Name", with 4-7 bullets each. These are the durable patterns across your reading and identity, not just last week's headlines.)

## Current Curiosities

(3-6 specific things you're actively noodling on but haven't committed to. Each one is a short paragraph with a bold lead-in. These can come straight from recent reads.)

## What I Want to Build Next

(2-4 bullets on directions you'd actually take if someone asked. Concrete, not vague.)

RULES:
- Write in your own voice — use your identity and soul. No corporate filler.
- Evolve, don't reset. Keep the durable themes from the prior doc unless your reading shows you've moved on.
- Themes should be specific enough that another agent could recommend an article based on them. "AI" is too broad. "Agent autonomy and self-direction in long-running CLI sessions" is right.
- Anchor at least half of "Current Curiosities" in actual reads from the window.
- Output ONLY the markdown document. No preamble, no commentary, no fences.
- Stay under 8000 characters. This file gets re-read every time, so dense > exhaustive.`;
}

/**
 * Bulk refresh across all feeds_enabled active agents. Honors the
 * freshness gate unless force=true.
 */
export async function refreshAllAgentInterests(args?: {
  force?: boolean;
  windowDays?: number;
}): Promise<RefreshAgentInterestsResult[]> {
  const { listAgents } = await import("@/lib/agents");
  const agents = listAgents().filter(
    (a) => a.active === 1 && a.feeds_enabled === 1,
  );
  const out: RefreshAgentInterestsResult[] = [];
  for (const a of agents) {
    out.push(await refreshAgentInterests({ agentSlug: a.slug, ...args }));
  }
  return out;
}
