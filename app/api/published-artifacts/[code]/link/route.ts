/**
 * POST — link a bundle to the caller's chat named by the X-Agents-Thread
 * header (or body.threadId), or to the harness session running in the herdr
 * pane named by X-Agents-Pane (artifacts.published_links). For agents-cli
 * `published-artifacts link`, which doesn't know its chat id.
 */
import { getApiSession } from "@/lib/api-auth";
import { getPublishedArtifact } from "@/lib/db";
import { autoLinkFromRequest, linksEnabled } from "@/lib/published-links";

export async function POST(request: Request, { params }: { params: Promise<{ code: string }> }) {
  if (!linksEnabled()) return Response.json({ error: "Published links are off" }, { status: 404 });
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const { code } = await params;
  if (!getPublishedArtifact(code)) return Response.json({ error: "Not found" }, { status: 404 });
  const body = await request.json().catch(() => ({} as Record<string, unknown>));
  const threadId = autoLinkFromRequest(request, session.userId, code, typeof body.threadId === "string" ? body.threadId : null);
  if (!threadId) {
    return Response.json({ error: "No chat of yours found for this request: pass --link-thread <id>, or run inside a harness session" }, { status: 404 });
  }
  return Response.json({ ok: true, threadId });
}
