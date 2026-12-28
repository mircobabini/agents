import { claimByHook, listCompactions, takesHandback } from "@/lib/orchestrator/compaction";
import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";

/** Compaction log for an orchestrator thread: when, context size before/after, and how the hand-back went. */
export async function GET(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const url = new URL(request.url);
  const threadId = continuedThreadId(url.searchParams.get("threadId") ?? "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view compactions" }, { status: 403 });

  const limit = Number(url.searchParams.get("limit") ?? 20);
  return Response.json({ items: listCompactions(threadId, Number.isFinite(limit) ? limit : 20) });
}

/**
 * The Claude Code SessionStart "compact" hook (or Antigravity's PreInvocation hook) claims the
 * hand-back for a compaction that just happened and gets the text to inject; the wake then skips it. `text` is empty when the wake
 * already delivered it.
 */
export async function POST(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const threadId = continuedThreadId(typeof body.threadId === "string" ? body.threadId.trim() : "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });
  const trigger = body.trigger === "manual" || body.trigger === "auto" ? body.trigger : null;
  // Claude Code's SessionStart hook sends none; Antigravity's PreInvocation hook sends "agy".
  const harness = body.harness === "agy" ? "agy" : "claude";

  const auth = await requireThreadAccess(threadId, false, request);
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can claim a hand-back" }, { status: 403 });
  if (!takesHandback(threadId)) return Response.json({ error: "Not a top orchestrator chat", code: "not_orchestrator" }, { status: 409 });

  const claim = claimByHook({ threadId, userId: auth.userId, trigger, harness });
  return Response.json({ id: claim.rowId, text: claim.text, chars: claim.text.length, digestChars: claim.digestChars, alreadySent: claim.alreadySent });
}
