import { requireOwnedSessionThread, sessionErrorResponse } from "@/lib/sessions/guard";
import { sessionCloseCheck } from "@/lib/sessions/service";

/** What ending this chat's session would interrupt: a running turn, a question, background shells. */
export async function GET(request: Request, ctx: { params: Promise<{ threadId: string }> }) {
  const threadId = await requireOwnedSessionThread(request, ctx.params);
  if (threadId instanceof Response) return threadId;
  try {
    return Response.json(await sessionCloseCheck(threadId));
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
