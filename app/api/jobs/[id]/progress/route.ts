/** POST /api/jobs/[id]/progress { workerId, lines: string[] } → { ok, cancel } — append milestone lines. */
import { getDb } from "@/lib/db";
import { appendProgress, getRun } from "@/lib/jobs/store";
import { loadRunParam, readJson, requireWorker } from "@/lib/jobs/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const body = await readJson<{ workerId?: string; lines?: unknown }>(request);
  if (body instanceof Response) return body;
  const workerId = await requireWorker(request, body.workerId);
  if (workerId instanceof Response) return workerId;
  const run = await loadRunParam(params);
  if (run instanceof Response) return run;
  const lines = Array.isArray(body.lines) ? body.lines.filter((l): l is string => typeof l === "string").slice(0, 50) : [];
  const ok = appendProgress(getDb(), run.id, workerId, lines);
  // Piggyback the cancel flag so a cancel lands before the next heartbeat.
  const cancel = Boolean(getRun(getDb(), run.id)?.cancel_requested_at);
  return Response.json({ ok, cancel }, { status: ok ? 200 : 409 });
}
