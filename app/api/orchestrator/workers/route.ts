import { compressedJson } from "@/lib/json-response";
import { linkWorker, listManagedWorkers, unlinkWorker } from "@/lib/orchestrator/store";
import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";

/** List managed worker chats linked to an orchestrator thread. */
export async function GET(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const url = new URL(request.url);
  const threadId = continuedThreadId(url.searchParams.get("threadId") ?? "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view managed workers" }, { status: 403 });

  return compressedJson(request, { items: listManagedWorkers(threadId, auth.userId) });
}

/** Link a worker thread to an orchestrator thread. */
export async function POST(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const threadId = continuedThreadId(typeof body.threadId === "string" ? body.threadId.trim() : "");
  const workerThreadId = continuedThreadId(typeof body.workerThreadId === "string" ? body.workerThreadId.trim() : "");
  const roleLabel = typeof body.roleLabel === "string" ? body.roleLabel.trim() : null;
  if (!threadId || !workerThreadId) return Response.json({ error: "threadId and workerThreadId are required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request);
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can link workers" }, { status: 403 });

  const linked = linkWorker(threadId, workerThreadId, auth.userId, roleLabel);
  if (!linked) return Response.json({ error: "Worker thread not found or not owned by caller" }, { status: 404 });
  return Response.json({ ok: true, items: listManagedWorkers(threadId, auth.userId) }, { status: 201 });
}

/** Unlink a worker thread from an orchestrator thread. */
export async function DELETE(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const url = new URL(request.url);
  const threadId = continuedThreadId(url.searchParams.get("threadId") ?? "");
  const workerThreadId = continuedThreadId(url.searchParams.get("workerThreadId") ?? "");
  if (!threadId || !workerThreadId) return Response.json({ error: "threadId and workerThreadId are required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request);
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can unlink workers" }, { status: 403 });

  unlinkWorker(threadId, workerThreadId, auth.userId);
  return Response.json({ ok: true });
}
