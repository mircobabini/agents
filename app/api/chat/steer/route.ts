import { requireThreadAccess } from "@/lib/thread-auth";
import { pushSteer } from "@/lib/chat-steer";

// Mid-loop nudge endpoint. The client POSTs here while a response is streaming;
// the text is pushed into the thread's in-process steer channel and drained by
// the running /api/chat request's `prepareStep` before its next tool step.
//
// Returns { status: "queued" } when an active stream accepted the nudge, or
// { status: "no-active-stream" } when the response already finished — the
// client then falls back to sending it as a normal message.
export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { threadId?: string; text?: string };
    const threadId = body.threadId?.trim();
    const text = body.text?.trim();

    if (!threadId || !text) {
      return Response.json({ error: "threadId and text are required" }, { status: 400 });
    }

    // Only the chat's owner steers it; readers (admins, chat.team_read) can't.
    const auth = await requireThreadAccess(threadId, true, request);
    if (!auth.ok) return auth.response;

    const accepted = pushSteer(threadId, text);
    return Response.json({ status: accepted ? "queued" : "no-active-stream" });
  } catch (error) {
    console.error("[chat/steer] error", error);
    return Response.json({ error: "Unexpected steer error" }, { status: 500 });
  }
}
