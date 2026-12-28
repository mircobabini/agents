import { requireOwnedSessionThread, sessionErrorResponse } from "@/lib/sessions/guard";
import { sendSessionKeys } from "@/lib/sessions/service";

/** Send keys (Enter, Escape, Up, Down, Tab, digits, y/n) — answers a blocked harness dialog. */
export async function POST(request: Request, ctx: { params: Promise<{ threadId: string }> }) {
  const threadId = await requireOwnedSessionThread(request, ctx.params);
  if (threadId instanceof Response) return threadId;
  let body: { keys?: unknown };
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (!Array.isArray(body.keys) || !body.keys.every((k) => typeof k === "string")) return Response.json({ error: "keys must be a string array" }, { status: 400 });
  try {
    await sendSessionKeys(threadId, body.keys as string[]);
    return Response.json({ ok: true });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
