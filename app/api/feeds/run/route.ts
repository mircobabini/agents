/**
 * Run a full skim → read → deep pass for one agent or every feeds_enabled
 * agent. This is what the cron runner hits.
 *
 *   POST /api/feeds/run  { agentSlug?, skim?, read?, deep?, readingList?, watch? }
 *
 * If `agentSlug` is omitted, runs for every feeds_enabled active agent, taking
 * each agent's lock just before its run and skipping agents that are locked.
 * Pass limits default to PASS_LIMITS in plugins/feeds/lib/reading.ts; `watch`
 * defaults to 0, so only callers that pass it run video watches.
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { runForAgent, runForAllAgents } from "@/plugins/feeds/lib/reading";
import { feedsRunLimitsSchema } from "@/plugins/feeds/lib/cycle";
import { feedsAgentLockMs } from "@/plugins/feeds/lib/watch-flag";
import { randomUUID } from "node:crypto";
import {
  acquireLock,
  lockRetryAfter,
  releaseLock,
} from "@/lib/scheduler/locks";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json().catch(() => ({}))) as {
    agentSlug?: string;
    skim?: number;
    read?: number;
    deep?: number;
    readingList?: number;
    watch?: number;
  };
  const parsed = feedsRunLimitsSchema.safeParse({
    skim: body.skim,
    read: body.read,
    deep: body.deep,
    readingList: body.readingList,
    watch: body.watch,
  });
  if (!parsed.success) {
    return Response.json(
      { error: "skim, read, deep, readingList, and watch must be non-negative integers" },
      { status: 400 },
    );
  }
  const owner = `api:${randomUUID()}`;
  const limits = { ...parsed.data, watch: parsed.data.watch ?? 0, signal: request.signal };

  try {
    if (body.agentSlug) {
      const lock = `feeds:agent:${body.agentSlug}`;
      if (!acquireLock(lock, owner, feedsAgentLockMs())) {
        return Response.json(
          { error: "locked", retryAfter: lockRetryAfter(lock) },
          { status: 429 },
        );
      }
      try {
        const run = await runForAgent({ agentSlug: body.agentSlug, ...limits });
        return Response.json({ ok: true, runs: [run] });
      } finally {
        releaseLock(lock, owner);
      }
    }
    const runs = await runForAllAgents({ ...limits, lockOwner: owner });
    return Response.json({ ok: true, runs });
  } catch (e) {
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 400 },
    );
  }
}
