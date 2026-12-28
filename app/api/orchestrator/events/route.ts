import { orchestratorEventStats } from "@/lib/orchestrator/events";
import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";

/** Worker wake events for an orchestrator thread: pending count, recent rows, and wake counters. */
export async function GET(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const url = new URL(request.url);
  const threadId = url.searchParams.get("threadId") ?? "";
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request);
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view orchestrator events" }, { status: 403 });

  const limit = Number(url.searchParams.get("limit") ?? 20);
  return Response.json(orchestratorEventStats(threadId, Number.isFinite(limit) ? limit : 20));
}
