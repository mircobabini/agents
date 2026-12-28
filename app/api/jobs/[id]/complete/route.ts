/** POST /api/jobs/[id]/complete { workerId, status, result?, error?, usage? } — finish a leased run. */
import { finishRun, jobErrorResponse, serializeRun, type WorkerCompleteBody } from "@/lib/jobs/service";
import { loadRunParam, readJson, requireWorker } from "@/lib/jobs/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const body = await readJson<WorkerCompleteBody & { workerId?: string }>(request);
  if (body instanceof Response) return body;
  const workerId = await requireWorker(request, body.workerId);
  if (workerId instanceof Response) return workerId;
  const run = await loadRunParam(params);
  if (run instanceof Response) return run;
  try {
    const outcome = await finishRun(run.id, workerId, body);
    return Response.json({ outcome: outcome.ok ? outcome.outcome : null, job: outcome.ok ? serializeRun(outcome.run) : null });
  } catch (error) {
    return jobErrorResponse(error);
  }
}
