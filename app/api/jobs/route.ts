/**
 * Background jobs.
 *
 * GET  /api/jobs?thread=<id>&status=a,b&limit=N&all=1 — list runs (own runs; a thread's runs if you can read it; all=1 for admins)
 * POST /api/jobs { type, input, title?, threadId?, priority?, workspaceId? } — enqueue
 */
import { getDb } from "@/lib/db";
import { jobErrorResponse, enqueueJob, serializeRun } from "@/lib/jobs/service";
import { listRuns } from "@/lib/jobs/store";
import { readJson, requireJobsUser, threadReadable } from "@/lib/jobs/http";

export async function GET(request: Request) {
  const user = await requireJobsUser(request);
  if (user instanceof Response) return user;
  const url = new URL(request.url);
  const threadId = url.searchParams.get("thread");
  const statuses = (url.searchParams.get("status") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const limit = Number.parseInt(url.searchParams.get("limit") || "50", 10);
  const parent = url.searchParams.get("parent");
  const all = url.searchParams.get("all") === "1" && user.role === "admin";

  if (threadId) {
    const denied = threadReadable(user, threadId);
    if (denied) return denied;
  }
  const runs = listRuns(getDb(), {
    userId: threadId || all ? undefined : user.userId,
    threadId,
    statuses,
    parentRunId: parent ? Number.parseInt(parent, 10) : undefined,
    topLevelOnly: !parent && url.searchParams.get("children") !== "1",
    limit: Number.isFinite(limit) ? limit : 50,
  });
  return Response.json({ jobs: runs.map((run) => serializeRun(run)) });
}

export async function POST(request: Request) {
  const user = await requireJobsUser(request);
  if (user instanceof Response) return user;
  const body = await readJson<{
    type?: string;
    input?: unknown;
    title?: string;
    threadId?: string;
    agentSlug?: string;
    priority?: number;
    workspaceId?: string;
  }>(request);
  if (body instanceof Response) return body;
  if (!body.type) return Response.json({ error: "type is required" }, { status: 400 });
  try {
    const run = enqueueJob({
      userId: user.userId,
      type: body.type,
      input: body.input,
      title: body.title,
      threadId: body.threadId,
      agentSlug: body.agentSlug,
      priority: body.priority,
      workspaceId: body.workspaceId,
      trigger: "api",
    });
    return Response.json({ job: serializeRun(run) }, { status: 201 });
  } catch (error) {
    return jobErrorResponse(error);
  }
}
