/** POST /api/jobs/[id]/cancel — cancel a run and its children (running ones stop at their next heartbeat). */
import { getDb } from "@/lib/db";
import { afterTransition, canUserCancelRun, canUserReadRun, serializeRun } from "@/lib/jobs/service";
import { cancelRun, getRun } from "@/lib/jobs/store";
import { loadRunParam, requireJobsUser } from "@/lib/jobs/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireJobsUser(request);
  if (user instanceof Response) return user;
  const run = await loadRunParam(params);
  if (run instanceof Response) return run;
  if (!canUserReadRun(user, run)) return Response.json({ error: "job not found" }, { status: 404 });
  if (!canUserCancelRun(user, run)) return Response.json({ error: "only the requester or an admin can cancel" }, { status: 403 });
  const outcome = cancelRun(getDb(), run.id);
  if (!outcome.ok) return Response.json({ error: `job is already ${outcome.status}` }, { status: 409 });
  await afterTransition(run.id);
  return Response.json({ job: serializeRun(getRun(getDb(), run.id)!) });
}
