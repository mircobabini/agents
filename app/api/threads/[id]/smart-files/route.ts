/**
 * GET /api/threads/[id]/smart-files — files edited or read by this chat's
 * built-in tools and harness session, plus linked/mentioned published artifacts.
 */
import { compressedJson } from "@/lib/json-response";
import { requireThreadAccess } from "@/lib/thread-auth";
import { teamReaderMayUseWorkspace } from "@/lib/chat-read-access";
import { getWorkspace } from "@/lib/workspaces";
import { isFeatureEnabled } from "@/lib/features";
import { canUseSessions } from "@/lib/sessions/guard";
import { workspaceLocalDiskBlock } from "@/lib/workspace-locality";
import { getThreadSmartFiles } from "@/lib/smart-files";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, false, request);
  if (!auth.ok) return auth.response;

  const workspaceId = (auth.thread as { workspace_id?: string | null }).workspace_id;
  if (!workspaceId) return Response.json({ error: "Thread has no workspace" }, { status: 404 });

  if (auth.memberRead === "team" && !teamReaderMayUseWorkspace(workspaceId, auth.userId)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const ws = getWorkspace(workspaceId);
  if (!ws || ws.status === "archived") return Response.json({ error: "Workspace unavailable" }, { status: 409 });

  const block = workspaceLocalDiskBlock(ws);
  if (block) return Response.json({ error: block.message, code: block.code }, { status: 409 });

  const canBrowse = auth.isAdmin || (isFeatureEnabled("sessions") && canUseSessions(ws, { userId: auth.userId, isAdmin: false }));
  if (!canBrowse) return Response.json({ error: "Forbidden" }, { status: 403 });

  try {
    const payload = await getThreadSmartFiles(ws, id, {
      canLinkPublished: isFeatureEnabled("artifacts.published_links"),
      isAdmin: auth.isAdmin,
      userId: auth.userId,
    });
    return compressedJson(request, payload);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Couldn't load smart files" },
      { status: 500 },
    );
  }
}
