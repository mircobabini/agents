import { wrapUpManagedWorkers, type WrapUpAction } from "@/lib/orchestrator/wrap-up";
import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";

const ACTIONS = new Set<WrapUpAction>(["done", "archive", "done_and_archive"]);

/** Run /done and/or archive managed worker threads owned by an orchestrator chat. */
export async function POST(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }

  const threadId = continuedThreadId(typeof body.threadId === "string" ? body.threadId.trim() : "");
  const rawAction = typeof body.action === "string" ? body.action : "";
  if (!threadId || !ACTIONS.has(rawAction as WrapUpAction)) {
    return Response.json({ error: "threadId and action (done | archive | done_and_archive) are required" }, { status: 400 });
  }
  const action = rawAction as WrapUpAction;

  const auth = await requireThreadAccess(threadId, false, request);
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can wrap up workers" }, { status: 403 });

  const workerIds = Array.isArray(body.workerIds)
    ? body.workerIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => continuedThreadId(id.trim()))
    : undefined;
  const force = body.force === true;

  const result = await wrapUpManagedWorkers({
    orchestratorThreadId: threadId,
    userId: auth.userId,
    action,
    workerIds,
    force,
  });
  // Every targeted worker failed: say so with a non-2xx; partial failures ride along in `errors`.
  const allFailed = result.errors.length > 0 && result.sentDone.length === 0 && result.archived.length === 0;
  return Response.json({ ok: !allFailed, ...result, ...(allFailed ? { error: "Wrap-up failed for every worker" } : {}) }, { status: allFailed ? 502 : 200 });
}
