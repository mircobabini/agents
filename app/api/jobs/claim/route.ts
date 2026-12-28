/**
 * POST /api/jobs/claim { workerId, capabilities: string[], max } — worker lease.
 * Returns { jobs: ClaimPayload[] } with the rendered prompt/command and run settings.
 */
import { getDb } from "@/lib/db";
import { expireAndFollowUp } from "@/lib/jobs/engine";
import { buildClaimPayload, leaseMs, type ClaimPayload } from "@/lib/jobs/service";
import { claimRuns } from "@/lib/jobs/store";
import { readJson, requireWorker } from "@/lib/jobs/http";

export async function POST(request: Request) {
  const body = await readJson<{ workerId?: string; capabilities?: unknown; max?: number }>(request);
  if (body instanceof Response) return body;
  const workerId = await requireWorker(request, body.workerId);
  if (workerId instanceof Response) return workerId;
  // "in-process" is the app's own capability; workers never get those runs.
  const capabilities = Array.isArray(body.capabilities)
    ? body.capabilities.filter((c): c is string => typeof c === "string" && c !== "in-process")
    : [];
  const max = Math.max(0, Math.min(16, Math.trunc(Number(body.max ?? 1)) || 0));
  await expireAndFollowUp();
  const runs = claimRuns(getDb(), { runnerId: workerId, capabilities, max, leaseMs: leaseMs() });
  const jobs: ClaimPayload[] = [];
  for (const run of runs) {
    const payload = buildClaimPayload(run);
    if (payload) jobs.push(payload);
  }
  return Response.json({ jobs });
}
