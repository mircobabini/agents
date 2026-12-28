import { requireOwnedSessionThread, sessionErrorResponse } from "@/lib/sessions/guard";
import { sessionSummary } from "@/lib/sessions/service";

/** What an ended session ran and how much context resuming it would load. */
export async function GET(request: Request, ctx: { params: Promise<{ threadId: string }> }) {
  const threadId = await requireOwnedSessionThread(request, ctx.params);
  if (threadId instanceof Response) return threadId;
  try {
    return Response.json(await sessionSummary(threadId));
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
