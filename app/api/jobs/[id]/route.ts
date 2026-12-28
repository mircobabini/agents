/** GET /api/jobs/[id] — one run with its progress log and children. */
import { getDb } from "@/lib/db";
import { canUserReadRun, serializeRun } from "@/lib/jobs/service";
import { childrenOf } from "@/lib/jobs/store";
import { loadRunParam, requireJobsUser } from "@/lib/jobs/http";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireJobsUser(request);
  if (user instanceof Response) return user;
  const run = await loadRunParam(params);
  if (run instanceof Response) return run;
  if (!canUserReadRun(user, run)) return Response.json({ error: "job not found" }, { status: 404 });
  // The input, raw result, and usage (a member's brief, worker output tails) are for the requester and admins,
  // not everyone who can read a shared thread.
  const includePrivate = user.role === "admin" || run.requested_by === user.userId;
  return Response.json({
    job: serializeRun(run, { includeLog: true, includePrivate }),
    children: childrenOf(getDb(), run.id).map((c) => serializeRun(c)),
  });
}
