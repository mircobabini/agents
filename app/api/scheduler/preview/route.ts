import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import type { ScheduleKind } from "@/lib/db";
import { errorResponse } from "@/lib/scheduler/api";
import { humanSchedule, nextFires, validateSchedule } from "@/lib/scheduler/schedule";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  try {
    const body = (await request.json()) as {
      schedule_kind: ScheduleKind;
      schedule_expr?: string | null;
      interval_seconds?: number | null;
      timezone?: string | null;
    };
    validateSchedule(
      body.schedule_kind,
      body.schedule_expr,
      body.interval_seconds,
      body.timezone,
    );
    const now = new Date();
    const schedule = {
      schedule_kind: body.schedule_kind,
      schedule_expr: body.schedule_expr || null,
      interval_seconds: body.interval_seconds || null,
      anchor_at: body.schedule_kind === "interval" ? now.toISOString() : null,
      timezone: body.timezone || null,
    };
    return Response.json({
      human: humanSchedule(schedule),
      next: nextFires(schedule, 5, now),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
