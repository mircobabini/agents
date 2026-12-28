import { getApiSession } from "@/lib/api-auth";
import { pushFeatureOn } from "@/lib/push/config";
import { notePresence } from "@/lib/push/presence";

/** An open tab reports whether the person is using the app, so no push goes out meanwhile. */
export async function POST(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (!pushFeatureOn()) return Response.json({ error: "Not found" }, { status: 404 });
  let body: { tabId?: unknown; focused?: unknown };
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (typeof body.tabId !== "string" || !body.tabId || typeof body.focused !== "boolean") return Response.json({ error: "tabId and focused are required" }, { status: 400 });
  notePresence(session.userId, body.tabId, body.focused);
  return Response.json({ ok: true });
}
