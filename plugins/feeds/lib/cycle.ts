import { z } from "zod";
import { listAgents } from "@/lib/agents";
import { refreshAllAgentInterests } from "@/lib/agent-interests";
import { getDb } from "@/lib/db";
import { expireOldReadingList, refreshAllSubscribed } from "@/lib/feeds";
import { acquireLock, releaseLock } from "@/lib/scheduler/locks";
import type { SchedulerRunContext } from "@/lib/scheduler/types";
import {
  runForAgent,
  SKIM_STRATEGIES,
  type SkimStrategy,
} from "./reading";
import { feedsAgentLockMs, videoWatchEnabled } from "./watch-flag";

/** Cycle runtime budget; longer while video watching is on. */
export function feedsCycleMaxRuntimeMs(watching = videoWatchEnabled()): number {
  return watching ? 1_200_000 : 600_000;
}

export const feedsCycleConfigSchema = z.object({
  skim: z.number().int().nonnegative(),
  read: z.number().int().nonnegative(),
  deep: z.number().int().nonnegative(),
  readingList: z.number().int().nonnegative(),
  watch: z.number().int().nonnegative(),
  refreshInterests: z.boolean(),
});

export type FeedsCycleConfig = z.infer<typeof feedsCycleConfigSchema>;

/** Pass budgets accepted by POST /api/feeds/run: each optional, a non-negative integer. */
export const feedsRunLimitsSchema = feedsCycleConfigSchema
  .pick({ skim: true, read: true, deep: true, readingList: true, watch: true })
  .partial();

export const FEEDS_CYCLE_DEFAULTS: FeedsCycleConfig = {
  skim: 30,
  read: 6,
  deep: 2,
  readingList: 9,
  watch: 3,
  refreshInterests: false,
};

export function splitBudget(
  total: number,
  slots: number,
  rotation = 0,
): number[] {
  if (slots <= 0) return [];
  const base = Math.floor(total / slots);
  const out = new Array<number>(slots).fill(base);
  for (let i = 0; i < total - base * slots; i++) {
    out[(rotation + i) % slots] += 1;
  }
  return out;
}

function rotateReadingStrategy(agentSlug: string): SkimStrategy {
  const db = getDb();
  return db.transaction(() => {
    const state = db
      .prepare("SELECT last_strategy FROM agent_reading_state WHERE agent_slug = ?")
      .get(agentSlug) as { last_strategy: number } | undefined;
    const strategyIndex = ((state?.last_strategy ?? -1) + 1) % SKIM_STRATEGIES.length;
    db
      .prepare(
        `INSERT INTO agent_reading_state (agent_slug, last_strategy, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(agent_slug) DO UPDATE SET
           last_strategy = excluded.last_strategy,
           updated_at = excluded.updated_at`,
      )
      .run(agentSlug, strategyIndex);
    return SKIM_STRATEGIES[strategyIndex];
  })();
}

export async function runFeedsCycle(
  config: FeedsCycleConfig,
  ctx: SchedulerRunContext,
) {
  const owner = `scheduler:${ctx.runId}`;
  const lines: string[] = [];
  let partial = false;

  if (acquireLock("feeds:refresh", owner, 300_000)) {
    try {
      const result = await refreshAllSubscribed();
      lines.push(
        `Refresh: ${result.feedsRefreshed} feeds, ${result.itemsInserted} new items, ${result.errors} errors`,
      );
      if (result.errors > 0) partial = true;
    } finally {
      releaseLock("feeds:refresh", owner);
    }
  } else {
    partial = true;
    lines.push("Refresh: skipped (locked)");
  }

  const agents = listAgents().filter(
    (agent) => agent.feeds_enabled === 1 && agent.active === 1,
  );
  const hour = Math.floor(Date.now() / 3_600_000);
  const skim = splitBudget(config.skim, agents.length, hour);
  const read = splitBudget(config.read, agents.length, hour);
  const deep = splitBudget(config.deep, agents.length, hour);
  const readingList = splitBudget(config.readingList, agents.length, hour);
  const watching = videoWatchEnabled();
  const watch = watching ? splitBudget(config.watch, agents.length, hour) : agents.map(() => 0);
  let attempted = 0;
  let succeeded = 0;
  try {
    expireOldReadingList();
  } catch {}

  for (let i = 0; i < agents.length; i++) {
    if (ctx.signal.aborted) throw new Error("Feeds cycle aborted");
    const agent = agents[i];
    if (!(skim[i] || read[i] || deep[i] || readingList[i] || watch[i])) {
      lines.push(`${agent.slug}: skipped (zero budget)`);
      continue;
    }
    const lock = `feeds:agent:${agent.slug}`;
    if (!acquireLock(lock, owner, feedsAgentLockMs(watching))) {
      partial = true;
      lines.push(`${agent.slug}: skipped (locked)`);
      continue;
    }
    attempted++;
    let strategy: SkimStrategy | null = null;
    try {
      strategy = rotateReadingStrategy(agent.slug);
      const result = await runForAgent({
        agentSlug: agent.slug,
        skimStrategy: strategy,
        skim: skim[i],
        read: read[i],
        deep: deep[i],
        readingList: readingList[i],
        watch: watch[i],
        signal: ctx.signal,
      });
      const detail = result.passes
        .map(
          (pass) =>
            `${pass.depth}=${pass.itemsProcessed}/${pass.itemsConsidered}(${pass.itemsErrored}err)`,
        )
        .join(" ");
      lines.push(`${agent.slug}: strategy=${strategy} ${detail}`);
      ctx.log(lines.at(-1) || agent.slug);
      if (result.passes.some((pass) => pass.itemsErrored > 0)) partial = true;
      succeeded++;
    } catch (error) {
      partial = true;
      lines.push(
        `${agent.slug}: strategy=${strategy ?? "unavailable"} error — ${error instanceof Error ? error.message : String(error)}`,
      );
      ctx.log(lines.at(-1) || agent.slug);
    } finally {
      releaseLock(lock, owner);
    }
  }

  if (attempted && !succeeded) throw new Error(lines.join("\n"));
  if (config.refreshInterests) {
    const results = await refreshAllAgentInterests({ force: false });
    const failed = results.filter((result) => !result.ok);
    partial ||= failed.length > 0;
    lines.push(
      `Interests: ${results.length - failed.length}/${results.length} refreshed or current`,
    );
  }
  return {
    status: partial ? ("partial" as const) : ("ok" as const),
    summary: lines.join("\n") || "No feeds-enabled agents",
  };
}
