import { requireOwnedSessionThread, sessionErrorResponse } from "@/lib/sessions/guard";
import { readSessionScreen } from "@/lib/sessions/service";

/** The pane's current screen as text (fallback view when there's no transcript yet). */
export async function GET(request: Request, ctx: { params: Promise<{ threadId: string }> }) {
  const threadId = await requireOwnedSessionThread(request, ctx.params);
  if (threadId instanceof Response) return threadId;
  try {
    return Response.json(await readSessionScreen(threadId));
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
