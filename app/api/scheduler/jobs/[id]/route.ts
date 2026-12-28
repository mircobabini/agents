import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import {
  getDb,
  getScheduledJob,
  type DbScheduledJob,
  type ScheduleKind,
} from "@/lib/db";
import {
  errorResponse,
  parseJobConfig,
  serializeJob,
  serializeJobType,
} from "@/lib/scheduler/api";
import { nextFire, validateSchedule } from "@/lib/scheduler/schedule";

type Params = { params: Promise<{ id: string }> };

function parseId(raw: string) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new Error("invalid job id");
  return id;
}

export async function GET(request: Request, { params }: Params) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  const job = getScheduledJob(parseId((await params).id));
  if (!job) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({
    job: serializeJob(job),
    jobType: serializeJobType(job.job_type),
  });
}

export async function PATCH(request: Request, { params }: Params) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;

  try {
    const id = parseId((await params).id);
    const current = getScheduledJob(id);
    if (!current) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    const body = (await request.json()) as {
      name?: string;
      schedule_kind?: ScheduleKind;
      schedule_expr?: string | null;
      interval_seconds?: number | null;
      timezone?: string | null;
      config?: unknown;
      enabled?: boolean;
      paused_note?: string | null;
    };
    const kind = body.schedule_kind ?? current.schedule_kind;
    const expr =
      body.schedule_expr !== undefined
        ? body.schedule_expr
        : current.schedule_expr;
    const seconds =
      body.interval_seconds !== undefined
        ? body.interval_seconds
        : current.interval_seconds;
    const timezone =
      body.timezone !== undefined ? body.timezone : current.timezone;
    validateSchedule(kind, expr, seconds, timezone);
    const oldConfig = JSON.parse(current.config || "{}") as object;
    const config = parseJobConfig(
      current.job_type,
      body.config === undefined ? oldConfig : body.config,
    );
    const enabled = body.enabled ?? current.enabled === 1;
    const now = new Date();
    const resetAnchor =
      kind === "interval" &&
      (current.schedule_kind !== kind || body.interval_seconds !== undefined);
    const anchor =
      kind === "interval"
        ? resetAnchor
          ? now.toISOString()
          : current.anchor_at || now.toISOString()
        : null;
    const schedule = {
      schedule_kind: kind,
      schedule_expr: kind === "cron" ? expr : null,
      interval_seconds: kind === "interval" ? seconds : null,
      anchor_at: anchor,
      timezone: kind === "cron" ? timezone : null,
    };
    if (body.name !== undefined && !body.name.trim()) {
      throw new Error("name is required");
    }
    const job = getDb().transaction(() => {
      getDb()
        .prepare(
          `UPDATE scheduled_jobs SET
             name = ?, schedule_kind = ?, schedule_expr = ?, interval_seconds = ?,
             anchor_at = ?, timezone = ?, config = ?, enabled = ?, paused_note = ?,
             next_run_at = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND archived_at IS NULL`,
        )
        .run(
          body.name?.trim() ?? current.name,
          kind,
          schedule.schedule_expr,
          schedule.interval_seconds,
          anchor,
          schedule.timezone,
          JSON.stringify(config),
          enabled ? 1 : 0,
          body.paused_note === undefined
            ? current.paused_note
            : body.paused_note,
          enabled ? nextFire(schedule, now).toISOString() : null,
          now.toISOString(),
          id,
        );
      return getDb()
        .prepare("SELECT * FROM scheduled_jobs WHERE id = ?")
        .get(id) as DbScheduledJob;
    })();
    return Response.json({ job: serializeJob(job) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  const id = parseId((await params).id);
  const now = new Date().toISOString();
  const result = getDb()
    .prepare(
      `UPDATE scheduled_jobs
       SET archived_at = ?, enabled = 0, next_run_at = NULL,
           version = version + 1, updated_at = ?
       WHERE id = ? AND archived_at IS NULL`,
    )
    .run(now, now, id);
  return result.changes
    ? Response.json({ ok: true })
    : Response.json({ error: "not found" }, { status: 404 });
}
