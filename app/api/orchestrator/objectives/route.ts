import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";
import { createObjective, currentObjective, isObjectiveSource, listObjectives } from "@/lib/orchestrator/tasks";

/** A thread's current objective and its history (oldest first). */
export async function GET(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const url = new URL(request.url);
  const threadId = continuedThreadId(url.searchParams.get("threadId") ?? "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view objectives" }, { status: 403 });

  return Response.json({ current: currentObjective(threadId), items: listObjectives(threadId) });
}

/** Append an objective: { threadId, text, source: user|orchestrator|decision, decisionId?, supersedesId? }. It supersedes the current one. */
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
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can set objectives" }, { status: 403 });

  const source = str("source") || "user";
  if (!isObjectiveSource(source)) return Response.json({ error: "Invalid source", code: "invalid_source" }, { status: 400 });
  const result = createObjective({
    orchestratorThreadId: threadId,
    userId: auth.userId,
    text: str("text"),
    source,
    decisionId: str("decisionId") || null,
    supersedesId: str("supersedesId") || null,
  });
  if (!result.ok) return Response.json({ error: result.message, code: result.code }, { status: result.status });
  return Response.json({ objective: result.objective }, { status: 201 });
}
