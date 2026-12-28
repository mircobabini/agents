import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";
import { createArtifact, isArtifactKind, listArtifacts } from "@/lib/orchestrator/tasks";

/** A thread's artifacts, newest first (`taskId` filters, `limit` ≤ 500). */
export async function GET(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const url = new URL(request.url);
  const threadId = continuedThreadId(url.searchParams.get("threadId") ?? "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view artifacts" }, { status: 403 });

  const limit = Number(url.searchParams.get("limit"));
  return Response.json({ items: listArtifacts(threadId, { taskId: url.searchParams.get("taskId") || null, limit: Number.isFinite(limit) && limit > 0 ? limit : undefined }) });
}

/** Record an artifact: { threadId, path, kind, taskId? }. A path already on the thread returns the existing row (200). */
export async function POST(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
  const threadId = continuedThreadId(str("threadId"));
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request);
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can record artifacts" }, { status: 403 });

  const kind = str("kind") || "other";
  if (!isArtifactKind(kind)) return Response.json({ error: "Invalid kind", code: "invalid_kind" }, { status: 400 });
  const result = createArtifact({ orchestratorThreadId: threadId, taskId: str("taskId") || null, path: str("path"), kind });
  if (!result.ok) return Response.json({ error: result.message, code: result.code }, { status: result.status });
  return Response.json({ artifact: result.artifact, created: result.created }, { status: result.created ? 201 : 200 });
}
