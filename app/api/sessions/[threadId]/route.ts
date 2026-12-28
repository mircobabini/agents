import { compressedJson } from "@/lib/json-response";
import { requireOwnedSessionThread, requireReadableSessionThread, sessionErrorResponse } from "@/lib/sessions/guard";
import { closeSession, getSession, sessionState } from "@/lib/sessions/service";

type Ctx = { params: Promise<{ threadId: string }> };

/** The session bound to a chat, with its live pane state (status, live line, dialog). */
export async function GET(request: Request, ctx: Ctx) {
  const access = await requireReadableSessionThread(request, ctx.params);
  if (access instanceof Response) return access;
  const { threadId } = access;
  // A reader gets what labels the transcript, not the pane: no screen, dialog, cwd, or queued prompt.
  if (access.viewer) {
    const s = getSession(threadId);
    return s
      ? compressedJson(request, { session: { harness: s.harness, model: s.model, created_at: s.created_at, closed_at: s.closed_at, cwd: "" }, pane: null, viewer: true })
      : Response.json({ error: "No session" }, { status: 404 });
  }
  try {
    const state = await sessionState(threadId);
    return state ? compressedJson(request, state) : Response.json({ error: "No session" }, { status: 404 });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}

/** Close the session's pane; the chat stays. `?check=1` refuses (409 session_busy) if it's busy. */
export async function DELETE(request: Request, ctx: Ctx) {
  const threadId = await requireOwnedSessionThread(request, ctx.params);
  if (threadId instanceof Response) return threadId;
  try {
    await closeSession(threadId, { confirmed: new URL(request.url).searchParams.get("check") !== "1" });
    return Response.json({ ok: true });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}

