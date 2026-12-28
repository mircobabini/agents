import { getApiSession } from "@/lib/api-auth";
import { getDb, getThread } from "@/lib/db";
import { nonAdminReadHold } from "@/lib/chat-read-access";
import { jobsEnabled } from "./enabled";
import { getJobUser, type JobUser } from "./service";
import { getRun } from "./store";
import type { DbRun } from "./types";

const WORKER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export async function readJson<T>(request: Request): Promise<T | Response> {
  try {
    return (await request.json()) as T;
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
}

function jobsDisabled(): Response {
  return Response.json({ error: "background jobs are off on this instance (Settings → Features → Background jobs)" }, { status: 404 });
}

/** Session or API key (unscoped, or scoped `jobs`) → fresh job user. */
export async function requireJobsUser(request: Request): Promise<JobUser | Response> {
  if (!jobsEnabled()) return jobsDisabled();
  const session = await getApiSession(request, { scope: "jobs" });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const user = getJobUser(session.userId);
  if (!user) return Response.json({ error: "Not authenticated" }, { status: 401 });
  return user;
}

/** Worker endpoints: an admin's API key carrying scope `jobs:worker`, plus a workerId. */
export async function requireWorker(request: Request, workerId: unknown): Promise<string | Response> {
  if (!jobsEnabled()) return jobsDisabled();
  const session = await getApiSession(request, { scope: "jobs:worker", requireScope: true });
  if (!session || session.authMethod !== "api-key") {
    return Response.json({ error: "worker API key with scope jobs:worker required" }, { status: 401 });
  }
  if (session.role !== "admin") return Response.json({ error: "worker keys must belong to an admin" }, { status: 403 });
  if (typeof workerId !== "string" || !WORKER_ID_RE.test(workerId)) {
    return Response.json({ error: "workerId must match [A-Za-z0-9._-]{1,64}" }, { status: 400 });
  }
  return workerId;
}

export async function loadRunParam(params: Promise<{ id: string }>): Promise<DbRun | Response> {
  const { id } = await params;
  const runId = Number.parseInt(id, 10);
  if (!Number.isFinite(runId) || String(runId) !== id) return Response.json({ error: "invalid job id" }, { status: 400 });
  const run = getRun(getDb(), runId);
  if (!run) return Response.json({ error: "job not found" }, { status: 404 });
  return run;
}

/** Thread read check without re-authenticating (scoped keys don't pass requireThreadAccess). */
export function threadReadable(user: JobUser, threadId: string): Response | null {
  const thread = getThread(threadId);
  if (!thread) return Response.json({ error: "Not found" }, { status: 404 });
  // The legacy shared flag honors the team-read holds (private, admin-only workspace).
  if (thread.user_id === user.userId || user.role === "admin" || (thread.shared === 1 && !nonAdminReadHold(thread))) return null;
  return Response.json({ error: "Forbidden" }, { status: 403 });
}
