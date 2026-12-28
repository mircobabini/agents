import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import { getDb, getScheduledJob } from "@/lib/db";
import { errorResponse } from "@/lib/scheduler/api";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  try {
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("invalid job id");
    const job = getScheduledJob(id);
    if (!job) return Response.json({ error: "not found" }, { status: 404 });
    const transaction = getDb().transaction(() => {
      const active = getDb()
        .prepare(
          "SELECT id FROM job_runs WHERE job_id = ? AND status IN ('queued','running') LIMIT 1",
        )
        .get(id) as { id: number } | undefined;
      if (active) return null;
      return getDb()
        .prepare(
          `INSERT INTO job_runs
            (job_id, job_name, job_type, job_version, config_snapshot, trigger, requested_by, scheduled_for, status)
           VALUES (?, ?, ?, ?, ?, 'manual', ?, NULL, 'queued')`,
        )
        .run(
          id,
          job.name,
          job.job_type,
          job.version,
          job.config,
          session!.email,
        ).lastInsertRowid;
    });
    const result = transaction.immediate();
    if (result === null) {
      return Response.json(
        { error: "job already has an active run" },
        { status: 409 },
      );
    }
    return Response.json({ runId: Number(result) }, { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
}
