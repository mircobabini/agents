import { setInboxMark, type InboxMarkAction } from "@/lib/inbox";
import { requireThreadAccess } from "@/lib/thread-auth";

const ACTIONS = new Set<InboxMarkAction>(["seen", "unread", "archive", "unarchive", "pin", "unpin"]);

export async function POST(request: Request) {
  let body: { threadId?: unknown; action?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const threadId = typeof body.threadId === "string" ? body.threadId : "";
  const action = body.action as InboxMarkAction;
  if (!threadId || !ACTIONS.has(action)) return Response.json({ error: "threadId and a valid action are required" }, { status: 400 });

  // The inbox lists only the caller's own threads, so marks are owner-only too.
  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:write" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner has inbox marks" }, { status: 403 });
  setInboxMark(auth.userId, threadId, action);
  return Response.json({ ok: true });
}
