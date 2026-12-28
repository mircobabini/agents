/**
 * POST /api/threads/[id]/clear — insert a /clear fence message.
 *
 * The chat route drops all history before the last fence when building the
 * model context. The DB transcript and UI history are untouched.
 */
import { requireThreadAccess } from "@/lib/thread-auth";
import { upsertMessage, createId, updateThread, getThread } from "@/lib/db";
import { CLEAR_MARKER } from "@/lib/session-commands";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;

  const msgId = createId();
  upsertMessage({
    id: msgId,
    threadId: id,
    role: "user",
    parts: [{ type: "text", text: CLEAR_MARKER }],
  });
  // Generated titles reset so the next message retitles; renamed and older titles stay.
  const titleReset = getThread(id)?.title_manual === 0;
  updateThread(id, {
    ...(titleReset ? { title: "New chat" } : {}),
    contextSummary: null,
    contextSummaryVersion: 0,
    contextSummaryAt: null,
    contextCompaction: null,
  });
  return Response.json({ ok: true, messageId: msgId, marker: CLEAR_MARKER, titleReset });
}
