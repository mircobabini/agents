import { createUIMessageStreamResponse } from "ai";
import { requireThreadAccess } from "@/lib/thread-auth";
import { getTurn, subscribeTurn } from "@/lib/chat-turns";
import { cutWhenUnreadable, memberCanStillRead } from "@/lib/chat-read-access";

// Reconnect to a thread's in-flight response. Replays the buffered chunks from
// the start, then tails live ones. 204 when nothing is running — a finished
// turn is already in the DB, so the client reloads the thread instead.
// The X-Turn-Message-Id header lets the client drop its partial copy of the
// assistant message before the replay rebuilds it.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, false, request);
  if (!auth.ok) return auth.response;

  const turn = getTurn(id);
  if (!turn || turn.done) return new Response(null, { status: 204 });

  // A member reading someone else's chat loses the live stream as soon as they lose access
  // (chat marked private, setting turned off); owners and admins keep theirs.
  const stream = auth.memberRead ? cutWhenUnreadable(subscribeTurn(turn), () => memberCanStillRead(id, auth.userId)) : subscribeTurn(turn);
  return createUIMessageStreamResponse({
    stream,
    headers: turn.messageId ? { "X-Turn-Message-Id": turn.messageId } : undefined,
  });
}
