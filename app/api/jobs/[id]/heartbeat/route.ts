/** POST /api/jobs/[id]/heartbeat { workerId, progress?: string[] } → { ok, cancel, status }. cancel=true means stop now. */
import { getDb } from "@/lib/db";
import { leaseMs } from "@/lib/jobs/service";
import { heartbeatRun } from "@/lib/jobs/store";
import { loadRunParam, readJson, requireWorker } from "@/lib/jobs/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const body = await readJson<{ workerId?: string; progress?: unknown }>(request);
  if (body instanceof Response) return body;
  const workerId = await requireWorker(request, body.workerId);
  if (workerId instanceof Response) return workerId;
  const run = await loadRunParam(params);
  if (run instanceof Response) return run;
  const progress = Array.isArray(body.progress) ? body.progress.filter((l): l is string => typeof l === "string").slice(0, 50) : undefined;
  return Response.json(heartbeatRun(getDb(), run.id, workerId, { leaseMs: leaseMs(), progress }));
}
