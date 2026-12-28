import { requireOwnedSessionThread, sessionErrorResponse } from "@/lib/sessions/guard";
import { sendSessionInput } from "@/lib/sessions/service";
import type { InputItem } from "@/lib/sessions/herdr.js";

/** Typed terminal input: an ordered list of key names ("Enter", "C-c", "Delete") and { text } runs. */
export async function POST(request: Request, ctx: { params: Promise<{ threadId: string }> }) {
  const threadId = await requireOwnedSessionThread(request, ctx.params);
  if (threadId instanceof Response) return threadId;
  let body: { input?: unknown };
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const ok = Array.isArray(body.input) && body.input.every((i) => typeof i === "string" || (!!i && typeof i === "object" && typeof (i as { text?: unknown }).text === "string"));
  if (!ok) return Response.json({ error: "input must be an array of key names or { text }" }, { status: 400 });
  try {
    await sendSessionInput(threadId, body.input as InputItem[]);
    return Response.json({ ok: true });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
