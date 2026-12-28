import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";
import { applyTaskChange, getTask, isTaskEffort, isTaskStatus, listTaskEvents } from "@/lib/orchestrator/tasks";

/** One task with its event history (oldest first). */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const { id } = await params;
  const task = getTask(id);
  // An unknown task authenticates first, then 404s on the empty thread id.
  const auth = await requireThreadAccess(task?.orchestratorThreadId ?? "", false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view tasks" }, { status: 403 });
  return Response.json({ task, events: listTaskEvents(id) });
}

/** Change a task: { status?, model?, effort?, pinned?, note? }. Each changed field appends a task event; a note alone appends a `note` event. */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const { id } = await params;
  const task = getTask(id);
  const auth = await requireThreadAccess(task?.orchestratorThreadId ?? "", false, request, { scope: "inbox:write" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can change tasks" }, { status: 403 });

  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (body.status !== undefined && !isTaskStatus(body.status)) return Response.json({ error: "Invalid status", code: "invalid_status" }, { status: 400 });
  if (body.effort !== undefined && !isTaskEffort(body.effort)) return Response.json({ error: "Invalid effort", code: "invalid_effort" }, { status: 400 });
  if (body.model !== undefined && (typeof body.model !== "string" || !body.model.trim())) return Response.json({ error: "Invalid model", code: "invalid_model" }, { status: 400 });
  if (body.pinned !== undefined && typeof body.pinned !== "boolean") return Response.json({ error: "pinned must be a boolean", code: "invalid_pinned" }, { status: 400 });

  const result = applyTaskChange(id, {
    status: isTaskStatus(body.status) ? body.status : undefined,
    model: typeof body.model === "string" ? body.model : undefined,
    effort: isTaskEffort(body.effort) ? body.effort : undefined,
    pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
    note: typeof body.note === "string" ? body.note : null,
  });
  if (!result.ok) return Response.json({ error: result.message, code: result.code }, { status: result.status });
  return Response.json({ task: result.task, changed: result.changed });
}
