import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import {
  getDb,
  listScheduledJobs,
  type DbScheduledJob,
  type ScheduleKind,
} from "@/lib/db";
import {
  errorResponse,
  parseJobConfig,
  serializeJob,
} from "@/lib/scheduler/api";
import { nextFire, validateSchedule } from "@/lib/scheduler/schedule";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;

  const db = getDb();
  const jobs = listScheduledJobs().map((job) => ({
    ...serializeJob(job),
    latestRun:
      db
        .prepare(
          "SELECT * FROM job_runs WHERE job_id = ? ORDER BY id DESC LIMIT 1",
        )
        .get(job.id) ?? null,
    activeRun: Boolean(
      db
        .prepare(
          "SELECT 1 FROM job_runs WHERE job_id = ? AND status IN ('queued','running') LIMIT 1",
        )
        .get(job.id),
    ),
  }));
  return Response.json({ jobs });
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;

  try {
    const body = (await request.json()) as {
      name?: string;
      job_type?: string;
      schedule_kind?: ScheduleKind;
      schedule_expr?: string | null;
      interval_seconds?: number | null;
      timezone?: string | null;
      config?: unknown;
      enabled?: boolean;
      paused_note?: string | null;
    };
    if (!body.name?.trim() || !body.job_type || !body.schedule_kind) {
      throw new Error("name, job_type, and schedule_kind are required");
    }
    validateSchedule(
      body.schedule_kind,
      body.schedule_expr,
      body.interval_seconds,
      body.timezone,
    );
    const config = parseJobConfig(body.job_type, body.config);
    const now = new Date();
    const anchor =
      body.schedule_kind === "interval" ? now.toISOString() : null;
    const schedule = {
      schedule_kind: body.schedule_kind,
      schedule_expr:
        body.schedule_kind === "cron" ? body.schedule_expr || null : null,
      interval_seconds:
        body.schedule_kind === "interval"
          ? body.interval_seconds || null
          : null,
      anchor_at: anchor,
      timezone:
        body.schedule_kind === "cron" ? body.timezone || null : null,
    };
    const result = getDb()
      .prepare(
        `INSERT INTO scheduled_jobs
          (name, job_type, schedule_kind, schedule_expr, interval_seconds,
           anchor_at, timezone, config, enabled, paused_note, next_run_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        body.name.trim(),
        body.job_type,
        schedule.schedule_kind,
        schedule.schedule_expr,
        schedule.interval_seconds,
        anchor,
        schedule.timezone,
        JSON.stringify(config),
        body.enabled ? 1 : 0,
        body.paused_note || null,
        body.enabled ? nextFire(schedule, now).toISOString() : null,
        now.toISOString(),
      );
    const job = getDb()
      .prepare("SELECT * FROM scheduled_jobs WHERE id = ?")
      .get(result.lastInsertRowid) as DbScheduledJob;
    return Response.json({ job: serializeJob(job) }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
