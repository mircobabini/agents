import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import {
  getDb,
  listRecentJobRuns,
  listScheduledJobs,
} from "@/lib/db";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  const rows = getDb()
    .prepare("SELECT key, value FROM scheduler_state")
    .all() as Array<{
      key: string;
      value: string | null;
    }>;
  const state = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  const lastTick = state.last_tick_at || null;
  const enabled = process.env.SCHEDULER_ENABLED !== "0";
  const recentRuns = listRecentJobRuns(28).map((run) => ({
    id: run.id,
    job_id: run.job_id,
    job_name: run.job_name,
    status: run.status,
    trigger: run.trigger,
    started_at: run.started_at,
    created_at: run.created_at,
    duration_ms: run.duration_ms,
    summary: run.summary,
  }));
  const upcoming = listScheduledJobs()
    .filter((job) => job.enabled && job.next_run_at && !job.archived_at)
    .map((job) => ({
      job_id: job.id,
      name: job.name,
      next_run_at: job.next_run_at!,
    }))
    .sort((a, b) => a.next_run_at.localeCompare(b.next_run_at))
    .slice(0, 8);
  return Response.json({
    enabled,
    runnerId: state.runner_id || null,
    startedAt: state.started_at || null,
    lastTickAt: lastTick,
    healthy:
      enabled &&
      Boolean(lastTick) &&
      Date.now() - new Date(lastTick!).getTime() < 90_000,
    recentRuns,
    upcoming,
  });
}
