import { requireThreadAccess } from "@/lib/thread-auth";
import { stopTurn } from "@/lib/chat-turns";

// Explicit stop. Turns no longer abort when the client disconnects, so the
// stop button has to tell the server.
export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { threadId?: string; userMessageId?: string };
  const threadId = body.threadId?.trim();
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, true, request);
  if (!auth.ok) return auth.response;

  return Response.json({ stopped: stopTurn(threadId, body.userMessageId?.trim() || undefined) });
}
